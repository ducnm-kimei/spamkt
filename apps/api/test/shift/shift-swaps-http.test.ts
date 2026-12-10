// S5-06c: real HTTP, transactions, RLS and performer locks; no mocked persistence.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { localDayUtcRange, utcMsToLocal, type ShiftSwapDto } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key =
  | 'owner'
  | 'manager'
  | 'managerB'
  | 'own'
  | 'other'
  | 'nonperformer'
  | 'registerB'
  | 'revoked'
  | 'none'
  | 'foreign';
type Segment = { startsLocal: string; endsLocal: string };
let server: Server;
let tenant: string;
let foreignTenant: string;
let A: string;
let B: string;
let actors: Record<Key, SignedIn>;
let full: string;
let foreignBranchTemplate: string;
const sourceSegments = [
  { startsLocal: '08:00', endsLocal: '12:00' },
  { startsLocal: '13:00', endsLocal: '17:00' },
];
const targetSegments = [
  { startsLocal: '09:00', endsLocal: '11:00' },
  { startsLocal: '14:00', endsLocal: '18:00' },
];
const today = utcMsToLocal(Date.now()).date;
const date = (days: number) =>
  new Date(Date.parse(today) + days * 86_400_000).toISOString().slice(0, 10);
const at = (workDate: string, time: string) => {
  const [start] = localDayUtcRange(workDate);
  const [hours, minutes] = time.split(':').map(Number);
  return new Date(start + (hours! * 60 + minutes!) * 60_000).toISOString();
};
const path = (branch = A) => `/branches/${branch}/shift-swaps`;
const listPath = (from: string, to = from, branch = A) => `${path(branch)}?from=${from}&to=${to}`;
const bodyOf = (sourceWorkDate: string, targetWorkDate = date(90), targetTemplateId = full) => ({
  sourceWorkDate,
  targetWorkDate,
  targetTemplateId,
});
const call = (key: Key, method: string, url: string, body?: unknown) =>
  send(
    server.port,
    method,
    `${key === 'foreign' ? 'foreign' : 'swaps'}.spa.localhost:${server.port}`,
    url,
    {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );

async function template(branch = A, segments = targetSegments) {
  const response = await call('owner', 'POST', `/branches/${branch}/shift-templates`, {
    name: `Swap ${uuid()}`,
    segments,
  });
  expect(response.status, response.text).toBe(201);
  return json(response.text).id as string;
}
async function archive(templateId: string) {
  const response = await call('owner', 'PUT', `/branches/${A}/shift-templates/${templateId}`, {
    version: 1,
    name: `Archived ${uuid()}`,
    status: 'archived',
    segments: targetSegments,
  });
  expect(response.status, response.text).toBe(200);
}
async function seedDay(
  workDate: string,
  key: Key = 'own',
  branch = A,
  segments: Segment[] = sourceSegments,
  version = 3,
) {
  await withTenant(tenant, async (tx) => {
    for (const segment of segments)
      await tx.execute(sql`INSERT INTO shifts
        (id, tenant_id, branch_id, user_id, work_date, starts_at, ends_at, created_by, version)
        VALUES (${uuid()}::uuid, ${tenant}::uuid, ${branch}::uuid, ${actors[key].userId}::uuid,
          ${workDate}::date, ${at(workDate, segment.startsLocal)}::timestamptz,
          ${at(workDate, segment.endsLocal)}::timestamptz, ${actors.owner.userId}::uuid, ${version})`);
  });
}
async function pending(
  sourceWorkDate: string,
  targetWorkDate: string,
  key: Key = 'own',
  targetTemplateId = full,
  reason?: string,
) {
  await seedDay(sourceWorkDate, key);
  const response = await call(key, 'POST', path(), {
    ...bodyOf(sourceWorkDate, targetWorkDate, targetTemplateId),
    ...(reason === undefined ? {} : { reason }),
  });
  expect(response.status, response.text).toBe(201);
  return json(response.text) as unknown as ShiftSwapDto;
}
const shiftRows = () =>
  withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute<{
          id: string;
          branchId: string;
          userId: string;
          workDate: string;
          templateId: string | null;
          startsAt: string;
          endsAt: string;
          version: number;
        }>(sql`SELECT id::text, branch_id::text AS "branchId", user_id::text AS "userId",
        work_date::text AS "workDate", template_id::text AS "templateId",
        to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "startsAt",
        to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "endsAt", version
        FROM shifts ORDER BY branch_id, user_id, work_date, starts_at, id`)
      ).rows,
  );
const requestRows = (id: string) =>
  withTenant(tenant, async (tx) => ({
    request: (await tx.execute(sql`SELECT * FROM shift_swap_requests WHERE id = ${id}::uuid`))
      .rows[0],
    history: (
      await tx.execute(sql`SELECT * FROM shift_swap_request_history
        WHERE request_id = ${id}::uuid ORDER BY created_at, id`)
    ).rows,
    audit: (
      await tx.execute(sql`SELECT id, action, object_id, before, after FROM audit_logs ORDER BY id`)
    ).rows,
    outbox: (await tx.execute(sql`SELECT id, event_type, payload FROM outbox_events ORDER BY id`))
      .rows,
  }));
const rosterAudit = (workDate: string) =>
  withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute(sql`SELECT actor_id, after FROM audit_logs WHERE action = 'shift.changed'
        AND object_id = ${A}::uuid AND after->>'mode' = 'swap'
        AND after->>'fromDate' = ${workDate}`)
      ).rows,
  );
const bookingSnapshot = () =>
  withTenant(tenant, async (tx) => ({
    appointments: (await tx.execute(sql`SELECT * FROM appointments ORDER BY id`)).rows,
    history: (await tx.execute(sql`SELECT * FROM appointment_status_history ORDER BY id`)).rows,
    reminders: (await tx.execute(sql`SELECT * FROM appointment_reminders ORDER BY id`)).rows,
    messages: (await tx.execute(sql`SELECT * FROM messages ORDER BY id, created_at`)).rows,
    events: (
      await tx.execute(sql`SELECT id, event_type, payload FROM outbox_events
        WHERE event_type NOT LIKE 'audit.%' AND event_type <> 'shift.changed'
          AND NOT (event_type = 'queue.job' AND payload->>'type' = 'shift.notify') ORDER BY id`)
    ).rows,
  }));

beforeAll(async () => {
  [tenant, foreignTenant] = [await createTestTenant(), await createTestTenant()];
  const entries: [Key, SignedIn][] = [];
  for (const key of [
    'owner',
    'manager',
    'managerB',
    'own',
    'other',
    'nonperformer',
    'registerB',
    'revoked',
    'none',
    'foreign',
  ] as const)
    entries.push([key, await signedIn(key === 'foreign' ? foreignTenant : tenant, `Swap ${key}`)]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B] = [uuid(), uuid()];
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: tenant, name: 'A' },
      { id: B, tenantId: tenant, name: 'B' },
    ]);
    const ids = await seedSystemRoles(tx, tenant);
    const managerRole = uuid();
    const registerRole = uuid();
    const revokedRole = uuid();
    await tx.insert(roles).values([
      { id: managerRole, tenantId: tenant, name: `Swap manager ${managerRole}` },
      { id: registerRole, tenantId: tenant, name: `Swap own ${registerRole}` },
      { id: revokedRole, tenantId: tenant, name: `Swap revoked ${revokedRole}` },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId: tenant, roleId: managerRole, permissionKey: 'shift.manage', scope: 'branch' },
      { tenantId: tenant, roleId: registerRole, permissionKey: 'shift.register', scope: 'own' },
      { tenantId: tenant, roleId: revokedRole, permissionKey: 'shift.manage', scope: 'branch' },
      { tenantId: tenant, roleId: revokedRole, permissionKey: 'shift.register', scope: 'own' },
    ]);
    await tx.insert(userBranchRoles).values([
      { tenantId: tenant, userId: actors.owner.userId, roleId: ids.owner, branchId: null },
      ...(['owner', 'own', 'other', 'nonperformer'] as const).map((key) => ({
        tenantId: tenant,
        userId: actors[key].userId,
        roleId: registerRole,
        branchId: A,
      })),
      { tenantId: tenant, userId: actors.manager.userId, roleId: managerRole, branchId: A },
      { tenantId: tenant, userId: actors.revoked.userId, roleId: revokedRole, branchId: A },
      { tenantId: tenant, userId: actors.managerB.userId, roleId: managerRole, branchId: B },
      { tenantId: tenant, userId: actors.own.userId, roleId: registerRole, branchId: B },
      { tenantId: tenant, userId: actors.registerB.userId, roleId: registerRole, branchId: B },
    ]);
    for (const branch of [A, B])
      for (const key of ['owner', 'own', 'other', 'manager', 'registerB', 'revoked'] as const)
        await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
          VALUES (${tenant}::uuid, ${branch}::uuid, ${actors[key].userId}::uuid)`);
  });
  await withTenant(foreignTenant, async (tx) => {
    const ids = await seedSystemRoles(tx, foreignTenant);
    await tx.insert(userBranchRoles).values({
      tenantId: foreignTenant,
      userId: actors.foreign.userId,
      roleId: ids.owner,
      branchId: null,
    });
  });
  const app = await createApp(config, createLogger('silent'), [], {
    tenantResolver: {
      resolve: async (req) => (req.headers.host?.startsWith('foreign') ? foreignTenant : tenant),
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
  full = await template();
  foreignBranchTemplate = await template(B);
}, 60_000);

afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('own shift swap requests HTTP', () => {
  it('returns 403 for every route without a functional permission', async () => {
    const id = uuid();
    for (const [method, url, body] of [
      ['POST', path(), bodyOf(date(10), date(11))],
      ['GET', listPath(date(10)), undefined],
      ['POST', `${path()}/${id}/cancel`, { version: 1 }],
      ['GET', `${path()}/${id}`, undefined],
      ['POST', `${path()}/${id}/approve`, { version: 1 }],
      ['POST', `${path()}/${id}/reject`, { version: 1, reason: 'Unavailable' }],
    ] as const)
      expect(codeOf(await call('none', method, url, body))).toBe('403 PERMISSION_DENIED');
  });

  it('creates a pending self request and records only history and audit, leaving shifts unchanged', async () => {
    const source = date(12);
    await seedDay(source);
    const before = await shiftRows();
    const response = await call('own', 'POST', path(), {
      ...bodyOf(source, date(13)),
      reason: 'Private request',
    });
    expect(response.status, response.text).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    const row = json(response.text) as unknown as ShiftSwapDto;
    expect(row).toMatchObject({
      branchId: A,
      userId: actors.own.userId,
      sourceWorkDate: source,
      targetWorkDate: date(13),
      targetTemplateId: full,
      status: 'pending',
      version: 1,
      reason: 'Private request',
      decidedBy: null,
      decidedAt: null,
      decisionReason: null,
    });
    expect(await shiftRows()).toEqual(before);
    const persisted = await requestRows(row.id);
    expect(persisted.history).toEqual([
      expect.objectContaining({
        from_status: null,
        to_status: 'pending',
        actor_user_id: actors.own.userId,
      }),
    ]);
    expect(persisted.audit.filter((a) => a.object_id === row.id)).toEqual([
      expect.objectContaining({
        action: 'shift_swap.requested',
        after: { branchId: A, userId: actors.own.userId },
      }),
    ]);
    expect(
      persisted.outbox.filter(
        (e) =>
          !String(e.event_type).startsWith('audit.') &&
          e.event_type !== 'shift.changed' &&
          !(
            e.event_type === 'queue.job' && (e.payload as { type?: string }).type === 'shift.notify'
          ),
      ),
    ).toEqual([]);
  });

  it('rejects an extra userId and requires register scope plus a source shift for branch staff', async () => {
    const source = date(14);
    await seedDay(source);
    await seedDay(source, 'manager');
    const body = bodyOf(source, date(15));
    const before = await shiftRows();
    expect(
      codeOf(await call('own', 'POST', path(), { ...body, userId: actors.other.userId })),
    ).toBe('400 BAD_REQUEST');
    for (const key of ['manager', 'registerB'] as const)
      expect(codeOf(await call(key, 'POST', path(), body))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('nonperformer', 'POST', path(), body))).toBe('422 SWAP_SOURCE_EMPTY');
    await withTenant(tenant, (tx) =>
      tx.execute(sql`UPDATE branch_performers SET status = 'inactive'
      WHERE branch_id = ${A}::uuid AND user_id = ${actors.other.userId}::uuid`),
    );
    try {
      expect(codeOf(await call('other', 'POST', path(), body))).toBe('422 SWAP_SOURCE_EMPTY');
    } finally {
      await withTenant(tenant, (tx) =>
        tx.execute(sql`UPDATE branch_performers SET status = 'active'
        WHERE branch_id = ${A}::uuid AND user_id = ${actors.other.userId}::uuid`),
      );
    }
    expect(await shiftRows()).toEqual(before);
    const rows = await withTenant(tenant, (tx) =>
      tx.execute(sql`SELECT id FROM shift_swap_requests
      WHERE source_work_date = ${source}::date`),
    );
    expect(rows.rows).toEqual([]);
  });

  it('conceals other branches, tenants, request ids and malformed paths after checking permission', async () => {
    const row = await pending(date(16), date(17));
    for (const [method, suffix, body] of [
      ['GET', '', undefined],
      ['POST', '/approve', { version: 1 }],
      ['POST', '/reject', { version: 1, reason: 'Unavailable' }],
    ] as const) {
      expect(codeOf(await call('own', method, `${path()}/${row.id}${suffix}`, body))).toBe(
        '403 PERMISSION_DENIED',
      );
      for (const key of ['managerB', 'foreign'] as const)
        expect(codeOf(await call(key, method, `${path()}/${row.id}${suffix}`, body))).toBe(
          '404 NOT_FOUND',
        );
      for (const url of [
        `${path(B)}/${row.id}`,
        `${path()}/${uuid()}`,
        `${path()}/bad-id`,
        `${path('bad-branch')}/${row.id}`,
      ])
        expect(codeOf(await call('owner', method, `${url}${suffix}`, body))).toBe('404 NOT_FOUND');
    }
    expect(codeOf(await call('foreign', 'POST', path(), bodyOf(date(16), date(17))))).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf(await call('foreign', 'GET', listPath(date(16))))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('managerB', 'GET', listPath(date(16))))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('other', 'POST', `${path()}/${row.id}/cancel`, { version: 1 }))).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf(await call('own', 'POST', `${path(B)}/${row.id}/cancel`, { version: 1 }))).toBe(
      '404 NOT_FOUND',
    );
    expect((await requestRows(row.id)).request).toMatchObject({ status: 'pending', version: 1 });
  });

  it('rechecks revoked register and manage grants on the very next call with the same token', async () => {
    const row = await pending(date(18), date(19), 'revoked');
    expect((await call('revoked', 'GET', `${path()}/${row.id}`)).status).toBe(200);
    expect((await call('revoked', 'GET', listPath(date(18)))).status).toBe(200);
    await withTenant(tenant, (tx) =>
      tx.execute(sql`DELETE FROM user_branch_roles
      WHERE user_id = ${actors.revoked.userId}::uuid`),
    );
    for (const [method, url, body] of [
      ['POST', path(), bodyOf(date(18), date(19))],
      ['GET', listPath(date(18)), undefined],
      ['POST', `${path()}/${row.id}/cancel`, { version: 1 }],
      ['GET', `${path()}/${row.id}`, undefined],
      ['POST', `${path()}/${row.id}/approve`, { version: 1 }],
      ['POST', `${path()}/${row.id}/reject`, { version: 1, reason: 'Unavailable' }],
    ] as const)
      expect(codeOf(await call('revoked', method, url, body))).toBe('403 PERMISSION_DENIED');
    expect((await requestRows(row.id)).request).toMatchObject({ status: 'pending', version: 1 });
  });

  it('validates the source, active branch template and target local date at creation', async () => {
    const source = date(20);
    expect(codeOf(await call('own', 'POST', path(), bodyOf(source, date(21))))).toBe(
      '422 SWAP_SOURCE_EMPTY',
    );
    await seedDay(source);
    const archived = await template();
    await archive(archived);
    expect(codeOf(await call('own', 'POST', path(), bodyOf(source, date(21), archived)))).toBe(
      '422 TEMPLATE_ARCHIVED',
    );
    for (const templateId of [foreignBranchTemplate, uuid()])
      expect(codeOf(await call('own', 'POST', path(), bodyOf(source, date(21), templateId)))).toBe(
        '404 NOT_FOUND',
      );
    expect(codeOf(await call('own', 'POST', path(), bodyOf(source, date(-1))))).toBe(
      '422 SWAP_DATE_IN_PAST',
    );
  });

  it('lists only own requests to staff and all requests to the branch manager', async () => {
    const own = await pending(date(22), date(23));
    const other = await pending(date(22), date(23), 'other');
    const staff = await call('own', 'GET', listPath(date(22), date(23)));
    const manager = await call('manager', 'GET', listPath(date(22), date(23)));
    expect(staff.status, staff.text).toBe(200);
    expect(manager.status, manager.text).toBe(200);
    expect((json(staff.text).items as ShiftSwapDto[]).map((r) => r.id)).toEqual([own.id]);
    expect((json(manager.text).items as ShiftSwapDto[]).map((r) => r.id).sort()).toEqual(
      [own.id, other.id].sort(),
    );
  });

  it('approves every source segment atomically, with UTC target times, target day version and audits', async () => {
    const row = await pending(date(24), date(25));
    // Occupancy is scoped to this performer at this branch; other rows must survive approval.
    await seedDay(date(25), 'other');
    await seedDay(date(25), 'own', B, [{ startsLocal: '19:00', endsLocal: '20:00' }], 5);
    const before = await shiftRows();
    const response = await call('manager', 'POST', `${path()}/${row.id}/approve`, { version: 1 });
    expect(response.status, response.text).toBe(200);
    expect(json(response.text)).toMatchObject({
      request: {
        status: 'approved',
        version: 2,
        decidedBy: actors.manager.userId,
        decisionReason: null,
      },
      affectedAppointmentIds: [],
    });
    const after = await shiftRows();
    expect(after.filter((s) => s.userId === row.userId && s.workDate === date(24))).toEqual([]);
    const target = after.filter(
      (s) => s.branchId === A && s.userId === row.userId && s.workDate === date(25),
    );
    expect(target).toHaveLength(2);
    expect(target.filter((s) => s.templateId === full)).toEqual(
      targetSegments.map((s) =>
        expect.objectContaining({
          startsAt: at(date(25), s.startsLocal),
          endsAt: at(date(25), s.endsLocal),
          version: 1,
        }),
      ),
    );
    expect(after.filter((s) => before.some((old) => old.id === s.id))).toEqual(
      before.filter(
        (s) => !(s.branchId === A && s.userId === row.userId && s.workDate === date(24)),
      ),
    );
    const persisted = await requestRows(row.id);
    expect(persisted.history).toHaveLength(2);
    expect(persisted.history).toContainEqual(
      expect.objectContaining({
        from_status: 'pending',
        to_status: 'approved',
        actor_user_id: actors.manager.userId,
      }),
    );
    expect(
      persisted.audit.filter((a) => a.object_id === row.id && a.action === 'shift_swap.decided'),
    ).toEqual([
      expect.objectContaining({ after: { branchId: A, userId: row.userId, status: 'approved' } }),
    ]);
    expect(await rosterAudit(date(24))).toEqual([
      {
        actor_id: actors.manager.userId,
        after: {
          mode: 'swap',
          createdCount: 2,
          removedCount: 2,
          skippedCount: 0,
          affectedCount: 0,
          fromDate: date(24),
          toDate: date(25),
          userId: row.userId,
        },
      },
    ]);
  });

  it('rolls back an overlap with another branch, preserving source, pending request, history and audit', async () => {
    const row = await pending(date(26), date(27));
    await seedDay(date(27), 'own', B);
    const before = { shifts: await shiftRows(), effects: await requestRows(row.id) };
    const response = await call('manager', 'POST', `${path()}/${row.id}/approve`, { version: 1 });
    expect(codeOf(response)).toBe('409 SHIFT_OVERLAP');
    expect(json(response.text).details).toEqual({ dates: [date(27)] });
    expect(await shiftRows()).toEqual(before.shifts);
    expect(await requestRows(row.id)).toEqual(before.effects);
    expect((await requestRows(row.id)).request).toMatchObject({ status: 'pending', version: 1 });
  });

  it('allows only one concurrent approval of the same version, without duplicate destination shifts', async () => {
    const row = await pending(date(28), date(29));
    const responses = await Promise.all(
      (['manager', 'owner'] as const).map((key) =>
        call(key, 'POST', `${path()}/${row.id}/approve`, { version: 1 }),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(codeOf(responses.find((r) => r.status === 409)!)).toBe('409 VERSION_CONFLICT');
    const winner = json(responses.find((r) => r.status === 200)!.text).request as ShiftSwapDto;
    const rows = await shiftRows();
    expect(rows.filter((s) => s.userId === row.userId && s.workDate === date(28))).toEqual([]);
    expect(rows.filter((s) => s.userId === row.userId && s.workDate === date(29))).toHaveLength(2);
    const persisted = await requestRows(row.id);
    expect(persisted.request).toMatchObject({
      status: 'approved',
      version: 2,
      decided_by: winner.decidedBy,
    });
    expect(persisted.history.filter((h) => h.from_status === 'pending')).toEqual([
      expect.objectContaining({ to_status: 'approved', actor_user_id: winner.decidedBy }),
    ]);
    expect(
      persisted.audit.filter((a) => a.object_id === row.id && a.action === 'shift_swap.decided'),
    ).toHaveLength(1);
    expect(await rosterAudit(date(28))).toHaveLength(1);
  });

  it('keeps a request pending if its target template is archived before approval', async () => {
    const targetTemplateId = await template();
    const row = await pending(date(30), date(31), 'own', targetTemplateId);
    await archive(targetTemplateId);
    const before = { shifts: await shiftRows(), effects: await requestRows(row.id) };
    expect(
      codeOf(await call('manager', 'POST', `${path()}/${row.id}/approve`, { version: 1 })),
    ).toBe('422 TEMPLATE_ARCHIVED');
    expect(await shiftRows()).toEqual(before.shifts);
    expect(await requestRows(row.id)).toEqual(before.effects);
  });

  it('keeps a request pending if its source shifts disappear before approval', async () => {
    const row = await pending(date(32), date(33));
    await withTenant(tenant, (tx) =>
      tx.execute(sql`DELETE FROM shifts WHERE branch_id = ${A}::uuid
      AND user_id = ${row.userId}::uuid AND work_date = ${row.sourceWorkDate}::date`),
    );
    const before = { shifts: await shiftRows(), effects: await requestRows(row.id) };
    expect(
      codeOf(await call('manager', 'POST', `${path()}/${row.id}/approve`, { version: 1 })),
    ).toBe('422 SWAP_SOURCE_EMPTY');
    expect(await shiftRows()).toEqual(before.shifts);
    expect(await requestRows(row.id)).toEqual(before.effects);
  });

  it('checks version before transition, forbids self-decision and cancels only the requester pending row', async () => {
    const self = await pending(date(34), date(35), 'owner');
    for (const [action, body] of [
      ['approve', { version: 1 }],
      ['reject', { version: 1, reason: 'Unavailable' }],
    ] as const)
      expect(codeOf(await call('owner', 'POST', `${path()}/${self.id}/${action}`, body))).toBe(
        '403 PERMISSION_DENIED',
      );
    const row = await pending(date(36), date(37));
    const url = `${path()}/${row.id}/cancel`;
    expect(codeOf(await call('other', 'POST', url, { version: 1 }))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('own', 'POST', url, { version: 2 }))).toBe('409 VERSION_CONFLICT');
    const before = await shiftRows();
    const cancelled = await call('own', 'POST', url, { version: 1 });
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(json(cancelled.text)).toMatchObject({ status: 'cancelled', version: 2 });
    expect(await shiftRows()).toEqual(before);
    expect((await requestRows(row.id)).history).toContainEqual(
      expect.objectContaining({
        from_status: 'pending',
        to_status: 'cancelled',
        actor_user_id: actors.own.userId,
      }),
    );
    for (const action of ['cancel', 'approve', 'reject'] as const) {
      const actor = action === 'cancel' ? 'own' : 'manager';
      const extra = action === 'reject' ? { reason: 'Unavailable' } : {};
      expect(
        codeOf(
          await call(actor, 'POST', `${path()}/${row.id}/${action}`, { version: 1, ...extra }),
        ),
      ).toBe('409 VERSION_CONFLICT');
      expect(
        codeOf(
          await call(actor, 'POST', `${path()}/${row.id}/${action}`, { version: 2, ...extra }),
        ),
      ).toBe('409 INVALID_TRANSITION');
    }
    const approved = await call('manager', 'POST', `${path()}/${self.id}/approve`, { version: 1 });
    expect(approved.status, approved.text).toBe(200);
    expect(
      codeOf(await call('manager', 'POST', `${path()}/${self.id}/approve`, { version: 2 })),
    ).toBe('409 INVALID_TRANSITION');
  });

  it('rejects without changing shifts and keeps both private reasons out of history, audit and outbox', async () => {
    const reason = `request-private-${uuid()}`;
    const decisionReason = `decision-private-${uuid()}`;
    const row = await pending(date(38), date(39), 'own', full, reason);
    const url = `${path()}/${row.id}`;
    const before = await shiftRows();
    for (const body of [
      { version: 1 },
      { version: 1, reason: ' ' },
      { version: 1, reason: 'x'.repeat(201) },
    ])
      expect(codeOf(await call('manager', 'POST', `${url}/reject`, body))).toBe('400 BAD_REQUEST');
    const response = await call('manager', 'POST', `${url}/reject`, {
      version: 1,
      reason: ` ${decisionReason} `,
    });
    expect(response.status, response.text).toBe(200);
    expect(json(response.text)).toMatchObject({
      request: {
        reason,
        decisionReason,
        status: 'rejected',
        version: 2,
        decidedBy: actors.manager.userId,
      },
      affectedAppointmentIds: [],
    });
    expect(await shiftRows()).toEqual(before);
    const { request, ...effects } = await requestRows(row.id);
    expect(request).toMatchObject({ reason, decision_reason: decisionReason, status: 'rejected' });
    expect(effects.history).toContainEqual(
      expect.objectContaining({ from_status: 'pending', to_status: 'rejected' }),
    );
    expect(effects.audit).toContainEqual(
      expect.objectContaining({
        object_id: row.id,
        action: 'shift_swap.decided',
        after: { branchId: A, userId: row.userId, status: 'rejected' },
      }),
    );
    expect(JSON.stringify(effects)).not.toContain(reason);
    expect(JSON.stringify(effects)).not.toContain(decisionReason);
    expect(JSON.stringify(effects)).not.toMatch(/"(?:reason|decision_reason|decisionReason)":/);
    expect(
      effects.outbox.filter(
        (e) =>
          !String(e.event_type).startsWith('audit.') &&
          e.event_type !== 'shift.changed' &&
          !(
            e.event_type === 'queue.job' && (e.payload as { type?: string }).type === 'shift.notify'
          ),
      ),
    ).toEqual([]);
    const detail = await call('manager', 'GET', url);
    expect(detail.status, detail.text).toBe(200);
    expect(json(detail.text)).toEqual(json(response.text));
    const ownList = await call('own', 'GET', listPath(date(38), date(39)));
    expect(
      (json(ownList.text).items as ShiftSwapDto[]).find((item) => item.id === row.id),
    ).toMatchObject({ reason, decisionReason });
    expect(await rosterAudit(date(38))).toEqual([]);
  });
});

async function appointments(workDate: string, times: string[]) {
  const service = uuid();
  const customer = uuid();
  const ids = times.map(() => uuid());
  await withTenant(tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, use_shifts)
      VALUES (${tenant}::uuid, ${A}::uuid, true) ON CONFLICT (tenant_id, branch_id) DO UPDATE SET use_shifts = true`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES (${service}::uuid, ${tenant}::uuid, ${`Swap treatment ${service}`}, 30)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${tenant}::uuid, ${A}::uuid, ${service}::uuid)`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
      VALUES (${customer}::uuid, ${tenant}::uuid, ${A}::uuid, 'manual')`);
    const values = times.map(
      (time, i) => sql`(${ids[i]}::uuid, ${tenant}::uuid, ${customer}::uuid,
      ${A}::uuid, ${service}::uuid, ${actors.own.userId}::uuid, ${at(workDate, time)}::timestamptz,
      ${at(workDate, time)}::timestamptz + interval '30 minutes',
      ${at(workDate, time)}::timestamptz + interval '35 minutes', 'confirmed', 'staff', ${actors.owner.userId}::uuid)`,
    );
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
      VALUES ${sql.join(values, sql`, `)}`);
  });
  return ids;
}

describe('shift swap affected appointment warnings', () => {
  it('previews and returns affected source appointments without modifying booking or messaging data', async () => {
    const row = await pending(date(40), date(41));
    const ids = await appointments(date(40), ['09:00']);
    const before = await bookingSnapshot();
    const url = `${path()}/${row.id}`;
    await withTenant(tenant, (tx) =>
      tx.execute(sql`UPDATE branch_booking_settings
      SET use_shifts = false WHERE branch_id = ${A}::uuid`),
    );
    const disabled = await call('manager', 'GET', url);
    expect(disabled.status, disabled.text).toBe(200);
    expect(json(disabled.text).affectedAppointmentIds).toEqual([]);
    await withTenant(tenant, (tx) =>
      tx.execute(sql`UPDATE branch_booking_settings
      SET use_shifts = true WHERE branch_id = ${A}::uuid`),
    );
    const previewShifts = await shiftRows();
    const previewEffects = await requestRows(row.id);
    const preview = await call('manager', 'GET', url);
    expect(preview.status, preview.text).toBe(200);
    expect(json(preview.text)).toMatchObject({
      request: { status: 'pending' },
      affectedAppointmentIds: ids,
    });
    expect(await shiftRows()).toEqual(previewShifts);
    expect(await requestRows(row.id)).toEqual(previewEffects);
    const response = await call('manager', 'POST', `${url}/approve`, { version: 1 });
    expect(response.status, response.text).toBe(200);
    expect(json(response.text)).toMatchObject({
      request: { status: 'approved' },
      affectedAppointmentIds: ids,
    });
    expect(await bookingSnapshot()).toEqual(before);
    expect(await rosterAudit(date(40))).toEqual([
      expect.objectContaining({ after: expect.objectContaining({ affectedCount: 1 }) }),
    ]);
  });

  it('retains coverage from the target template when swapping within the same local day', async () => {
    const row = await pending(date(42), date(42));
    const [covered, affected] = await appointments(date(42), ['09:00', '08:00']);
    const before = await bookingSnapshot();
    for (const [method, suffix, body] of [
      ['GET', '', undefined],
      ['POST', '/approve', { version: 1 }],
    ] as const) {
      const response = await call('manager', method, `${path()}/${row.id}${suffix}`, body);
      expect(response.status, response.text).toBe(200);
      expect(json(response.text).affectedAppointmentIds).toEqual([affected]);
      expect(json(response.text).affectedAppointmentIds).not.toContain(covered);
    }
    const shifts = (await shiftRows()).filter(
      (s) => s.branchId === A && s.userId === row.userId && s.workDate === row.targetWorkDate,
    );
    expect(shifts).toHaveLength(targetSegments.length);
    expect(shifts.every((s) => s.templateId === full && s.version === 4)).toBe(true);
    expect(await rosterAudit(date(42))).toEqual([
      expect.objectContaining({ after: expect.objectContaining({ removedCount: 2 }) }),
    ]);
    expect(await bookingSnapshot()).toEqual(before);
  });

  it('caps affected ids at 200 while auditing the full affected appointment count', async () => {
    const row = await pending(date(44), date(45));
    const ids = await appointments(
      date(44),
      Array.from({ length: 201 }, () => '09:00'),
    );
    const before = await bookingSnapshot();
    const response = await call('manager', 'POST', `${path()}/${row.id}/approve`, { version: 1 });
    expect(response.status, response.text).toBe(200);
    expect(json(response.text).affectedAppointmentIds).toEqual(ids.sort().slice(0, 200));
    expect(await rosterAudit(date(44))).toEqual([
      expect.objectContaining({ after: expect.objectContaining({ affectedCount: 201 }) }),
    ]);
    expect(await bookingSnapshot()).toEqual(before);
  });
});

describe('shift swap review regressions', () => {
  it.each([
    { source: 48, target: 49, segments: sourceSegments },
    { source: 68, target: 69, segments: [{ startsLocal: '19:00', endsLocal: '20:00' }] },
  ])(
    'rejects an occupied destination without losing shifts or appointments %j',
    async (fixture) => {
      const previousTemplate = await template(A, fixture.segments);
      const source = date(fixture.source);
      const target = date(fixture.target);
      const row = await pending(source, target);
      const assigned = await call('owner', 'PUT', `/branches/${A}/shifts/${row.userId}/${target}`, {
        version: 0,
        templateIds: [previousTemplate],
      });
      expect(assigned.status, assigned.text).toBe(200);
      const sourceAppointments = await appointments(source, ['09:00']);
      const targetAppointments = await appointments(target, [fixture.segments[0]!.startsLocal]);
      const before = {
        shifts: await shiftRows(),
        effects: await requestRows(row.id),
        booking: await bookingSnapshot(),
      };
      const preview = await call('manager', 'GET', `${path()}/${row.id}`);
      expect(preview.status, preview.text).toBe(200);
      expect(json(preview.text).affectedAppointmentIds).toEqual(sourceAppointments);
      expect(json(preview.text).affectedAppointmentIds).not.toContain(targetAppointments[0]);
      const response = await call('manager', 'POST', `${path()}/${row.id}/approve`, { version: 1 });
      expect(codeOf(response)).toBe('409 SHIFT_OVERLAP');
      expect(json(response.text).details).toEqual({ dates: [target] });
      expect(await shiftRows()).toEqual(before.shifts);
      expect(await requestRows(row.id)).toEqual(before.effects);
      expect(await bookingSnapshot()).toEqual(before.booking);
      expect(before.effects.request).toMatchObject({ status: 'pending', version: 1 });
    },
  );

  it('rejects the second request to an occupied day and preserves the first approved request', async () => {
    const morning = [{ startsLocal: '08:00', endsLocal: '12:00' }];
    const afternoon = [{ startsLocal: '13:00', endsLocal: '17:00' }];
    const morningTemplate = await template(A, morning);
    const afternoonTemplate = await template(A, afternoon);
    const first = await pending(date(50), date(52), 'own', morningTemplate);
    const second = await pending(date(51), date(52), 'own', afternoonTemplate);
    const approved = await call('manager', 'POST', `${path()}/${first.id}/approve`, { version: 1 });
    expect(approved.status, approved.text).toBe(200);
    const bookingIds = await appointments(date(52), ['09:00']);
    const before = {
      shifts: await shiftRows(),
      first: await requestRows(first.id),
      second: await requestRows(second.id),
      booking: await bookingSnapshot(),
    };
    const response = await call('manager', 'POST', `${path()}/${second.id}/approve`, {
      version: 1,
    });
    expect(codeOf(response)).toBe('409 SHIFT_OVERLAP');
    expect(json(response.text).details).toEqual({ dates: [date(52)] });
    expect(await shiftRows()).toEqual(before.shifts);
    expect(await requestRows(first.id)).toEqual(before.first);
    expect(await requestRows(second.id)).toEqual(before.second);
    expect(await bookingSnapshot()).toEqual(before.booking);
    expect(before.first.request).toMatchObject({ status: 'approved', version: 2 });
    expect(before.second.request).toMatchObject({ status: 'pending', version: 1 });
    expect(before.booking.appointments).toContainEqual(
      expect.objectContaining({ id: bookingIds[0] }),
    );
    const rows = (await shiftRows()).filter((s) => s.branchId === A && s.userId === first.userId);
    expect(rows.filter((s) => s.workDate === date(50))).toEqual([]);
    expect(rows.filter((s) => s.workDate === date(51))).toHaveLength(sourceSegments.length);
    const destination = rows.filter((s) => s.workDate === date(52));
    expect(destination).toHaveLength(1);
    expect(destination[0]).toMatchObject({
      templateId: morningTemplate,
      version: 1,
      startsAt: at(date(52), morning[0]!.startsLocal),
      endsAt: at(date(52), morning[0]!.endsLocal),
    });
  });

  it('allows one of two concurrent requests for the same destination and keeps the other pending', async () => {
    const morning = await template(A, [{ startsLocal: '08:00', endsLocal: '12:00' }]);
    const afternoon = await template(A, [{ startsLocal: '13:00', endsLocal: '17:00' }]);
    const first = await pending(date(70), date(72), 'own', morning);
    const second = await pending(date(71), date(72), 'own', afternoon);
    const requests = [first, second];
    const responses = await Promise.all(
      requests.map((row) => call('manager', 'POST', `${path()}/${row.id}/approve`, { version: 1 })),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const winnerIndex = responses.findIndex((r) => r.status === 200);
    const winner = requests[winnerIndex]!;
    const loser = requests[1 - winnerIndex]!;
    const failure = responses[1 - winnerIndex]!;
    expect(codeOf(failure)).toBe('409 SHIFT_OVERLAP');
    expect(json(failure.text).details).toEqual({ dates: [date(72)] });
    const shifts = (await shiftRows()).filter((s) => s.branchId === A && s.userId === first.userId);
    expect(shifts.filter((s) => s.workDate === winner.sourceWorkDate)).toEqual([]);
    expect(shifts.filter((s) => s.workDate === loser.sourceWorkDate)).toHaveLength(
      sourceSegments.length,
    );
    expect(shifts.filter((s) => s.workDate === date(72))).toEqual([
      expect.objectContaining({ templateId: winner.targetTemplateId, version: 1 }),
    ]);
    expect((await requestRows(winner.id)).request).toMatchObject({
      status: 'approved',
      version: 2,
    });
    const savedLoser = await requestRows(loser.id);
    expect(savedLoser.request).toMatchObject({ status: 'pending', version: 1 });
    expect(savedLoser.history).toHaveLength(1);
    expect(savedLoser.audit.filter((a) => a.object_id === loser.id)).toEqual([
      expect.objectContaining({ action: 'shift_swap.requested' }),
    ]);
  });

  it('rejects approval after the user is disabled and preserves all transaction effects', async () => {
    const row = await pending(date(54), date(55));
    await withTenant(tenant, (tx) =>
      tx.execute(sql`UPDATE users SET status = 'disabled', disabled_at = now()
        WHERE id = ${row.userId}::uuid`),
    );
    try {
      const before = { shifts: await shiftRows(), effects: await requestRows(row.id) };
      const response = await call('manager', 'POST', `${path()}/${row.id}/approve`, { version: 1 });
      expect(codeOf(response)).toBe('422 PERFORMER_NOT_ELIGIBLE');
      expect(await shiftRows()).toEqual(before.shifts);
      expect(await requestRows(row.id)).toEqual(before.effects);
      expect(before.effects.request).toMatchObject({ status: 'pending', version: 1 });
    } finally {
      await withTenant(tenant, (tx) =>
        tx.execute(sql`UPDATE users SET status = 'active', disabled_at = NULL
          WHERE id = ${row.userId}::uuid`),
      );
    }
  });

  it('lists reverse-date requests at both local date boundaries and excludes the preceding local day', async () => {
    const reverse = await pending(date(58), date(56));
    const preceding = await pending(date(57), date(57));
    for (const day of [date(56), date(58)]) {
      const response = await call('own', 'GET', listPath(day));
      expect(response.status, response.text).toBe(200);
      const ids = (json(response.text).items as ShiftSwapDto[]).map((row) => row.id);
      expect(ids).toContain(reverse.id);
      expect(ids).not.toContain(preceding.id);
    }
  });

  it.each([
    { source: -3, target: 60 },
    { source: 60, target: -1 },
  ])(
    'refuses creation with a past local date %j before persisting effects',
    async ({ source, target }) => {
      await seedDay(date(source));
      const before = { shifts: await shiftRows(), effects: await requestRows(uuid()) };
      const response = await call('own', 'POST', path(), bodyOf(date(source), date(target)));
      expect(codeOf(response)).toBe('422 SWAP_DATE_IN_PAST');
      expect(await shiftRows()).toEqual(before.shifts);
      expect(await requestRows(uuid())).toEqual(before.effects);
    },
  );

  it.each([
    { source: 0, target: 1, key: 'other' },
    { source: 1, target: 0, key: 'own' },
    { source: 0, target: 0, key: 'owner' },
  ] as const)(
    'rejects today at creation for either local work date %j',
    async ({ source, target, key }) => {
      await seedDay(date(source), key);
      const before = { shifts: await shiftRows(), effects: await requestRows(uuid()) };
      const response = await call(key, 'POST', path(), bodyOf(date(source), date(target)));
      expect(codeOf(response)).toBe('422 SWAP_DATE_IN_PAST');
      expect(await shiftRows()).toEqual(before.shifts);
      expect(await requestRows(uuid())).toEqual(before.effects);
    },
  );

  it('allows tomorrow as both local work dates at creation and approval', async () => {
    const tomorrow = date(1);
    const row = await pending(tomorrow, tomorrow, 'other');
    expect(row).toMatchObject({
      sourceWorkDate: tomorrow,
      targetWorkDate: tomorrow,
      status: 'pending',
    });
    const response = await call('manager', 'POST', `${path()}/${row.id}/approve`, { version: 1 });
    expect(response.status, response.text).toBe(200);
    expect(json(response.text)).toMatchObject({ request: { status: 'approved', version: 2 } });
    const shifts = (await shiftRows()).filter(
      (s) => s.branchId === A && s.userId === row.userId && s.workDate === tomorrow,
    );
    expect(shifts).toHaveLength(targetSegments.length);
    expect(shifts.every((s) => s.templateId === full && s.version === 4)).toBe(true);
  });

  it.each([
    { source: -2, target: 62 },
    { source: 64, target: -2 },
    { source: 0, target: 62 },
    { source: 65, target: 0 },
  ])(
    'rechecks elapsed dates when approving a saved pending request %j',
    async ({ source, target }) => {
      // Persist an older pending request without changing the HTTP authentication clock.
      const id = uuid();
      await seedDay(date(source));
      await withTenant(tenant, async (tx) => {
        await tx.execute(sql`INSERT INTO shift_swap_requests
        (id, tenant_id, branch_id, user_id, source_work_date, target_work_date, target_template_id)
        VALUES (${id}::uuid, ${tenant}::uuid, ${A}::uuid, ${actors.own.userId}::uuid,
          ${date(source)}::date, ${date(target)}::date, ${full}::uuid)`);
        await tx.execute(sql`INSERT INTO shift_swap_request_history
        (id, tenant_id, request_id, from_status, to_status, actor_user_id)
        VALUES (${uuid()}::uuid, ${tenant}::uuid, ${id}::uuid, NULL, 'pending', ${actors.own.userId}::uuid)`);
      });
      const before = { shifts: await shiftRows(), effects: await requestRows(id) };
      const response = await call('manager', 'POST', `${path()}/${id}/approve`, { version: 1 });
      expect(codeOf(response)).toBe('422 SWAP_DATE_IN_PAST');
      expect(await shiftRows()).toEqual(before.shifts);
      expect(await requestRows(id)).toEqual(before.effects);
      expect(before.effects.request).toMatchObject({ status: 'pending', version: 1 });
    },
  );

  it('orders the shift audit date range when the destination is earlier than the source', async () => {
    const row = await pending(date(74), date(73));
    const response = await call('manager', 'POST', `${path()}/${row.id}/approve`, { version: 1 });
    expect(response.status, response.text).toBe(200);
    expect(await rosterAudit(date(73))).toEqual([
      expect.objectContaining({
        after: expect.objectContaining({
          fromDate: date(73),
          toDate: date(74),
          userId: row.userId,
          removedCount: 2,
        }),
      }),
    ]);
  });

  it('refuses another requester cancellation without waiting for their performer lock', async () => {
    const row = await pending(date(76), date(77));
    const before = { shifts: await shiftRows(), effects: await requestRows(row.id) };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const acquired = new Promise<void>((resolve) => (locked = resolve));
    const holding = withTenant(tenant, async (tx) => {
      await tx.execute(sql`SELECT branch_id FROM branch_performers
        WHERE branch_id = ${A}::uuid AND user_id = ${row.userId}::uuid FOR NO KEY UPDATE`);
      locked();
      await gate;
    });
    let cancellation: ReturnType<typeof call> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([acquired, holding]);
      cancellation = call('other', 'POST', `${path()}/${row.id}/cancel`, { version: 1 });
      const response = await Promise.race([
        cancellation,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 5_000);
        }),
      ]);
      expect(response, 'Cancellation waited for another requester performer lock').toBeDefined();
      if (response !== undefined) expect(codeOf(response)).toBe('404 NOT_FOUND');
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      release();
      await holding;
      await cancellation;
    }
    expect(await shiftRows()).toEqual(before.shifts);
    expect(await requestRows(row.id)).toEqual(before.effects);
  }, 15_000);

  it('rejects a second pending request even when the first swaps within its source day', async () => {
    const row = await pending(date(78), date(78));
    const before = { shifts: await shiftRows(), effects: await requestRows(row.id) };
    const duplicate = await call('own', 'POST', path(), bodyOf(date(78), date(80)));
    expect(codeOf(duplicate)).toBe('409 SWAP_ALREADY_PENDING');
    expect(await shiftRows()).toEqual(before.shifts);
    expect(await requestRows(row.id)).toEqual(before.effects);
    const requests = await withTenant(tenant, (tx) =>
      tx.execute(sql`SELECT id::text
      FROM shift_swap_requests WHERE branch_id = ${A}::uuid AND user_id = ${row.userId}::uuid
        AND source_work_date = ${row.sourceWorkDate}::date`),
    );
    expect(requests.rows).toEqual([{ id: row.id }]);

    // The same source day at another branch or for another performer is independent.
    await seedDay(date(78), 'own', B);
    const anotherBranch = await call(
      'own',
      'POST',
      path(B),
      bodyOf(date(78), date(79), foreignBranchTemplate),
    );
    expect(anotherBranch.status, anotherBranch.text).toBe(201);
    const anotherPerformer = await pending(date(78), date(79), 'other');
    expect(anotherPerformer.userId).toBe(actors.other.userId);
  });

  it.each([
    { action: 'cancel', source: 80, target: 81, key: 'own' },
    { action: 'reject', source: 82, target: 83, key: 'manager' },
  ] as const)(
    'allows a new request after the pending request is $action',
    async ({ action, source, target, key }) => {
      const row = await pending(date(source), date(target));
      const before = await shiftRows();
      const decision = await call(key, 'POST', `${path()}/${row.id}/${action}`, {
        version: 1,
        ...(action === 'reject' ? { reason: 'Schedule changed' } : {}),
      });
      expect(decision.status, decision.text).toBe(200);
      const response = await call('own', 'POST', path(), bodyOf(date(source), date(target)));
      expect(response.status, response.text).toBe(201);
      const replacement = json(response.text) as unknown as ShiftSwapDto;
      expect(replacement.id).not.toBe(row.id);
      expect(replacement).toMatchObject({
        sourceWorkDate: row.sourceWorkDate,
        status: 'pending',
        version: 1,
      });
      expect(await shiftRows()).toEqual(before);
      expect((await requestRows(row.id)).request).toMatchObject({
        status: action === 'cancel' ? 'cancelled' : 'rejected',
        version: 2,
      });
    },
  );

  it('serializes concurrent creation so only one pending request claims a source day', async () => {
    const source = date(84);
    await seedDay(source);
    const before = await shiftRows();
    const responses = await Promise.all(
      [date(85), date(86)].map((target) => call('own', 'POST', path(), bodyOf(source, target))),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(codeOf(responses.find((r) => r.status === 409)!)).toBe('409 SWAP_ALREADY_PENDING');
    const winner = json(responses.find((r) => r.status === 201)!.text) as unknown as ShiftSwapDto;
    expect(winner).toMatchObject({ sourceWorkDate: source, status: 'pending', version: 1 });
    const requests = await withTenant(tenant, (tx) =>
      tx.execute(sql`SELECT id::text
      FROM shift_swap_requests WHERE branch_id = ${A}::uuid AND user_id = ${winner.userId}::uuid
        AND source_work_date = ${source}::date AND status = 'pending'`),
    );
    expect(requests.rows).toEqual([{ id: winner.id }]);
    const persisted = await requestRows(winner.id);
    expect(persisted.history).toHaveLength(1);
    expect(persisted.audit.filter((a) => a.object_id === winner.id)).toEqual([
      expect.objectContaining({ action: 'shift_swap.requested' }),
    ]);
    expect(await shiftRows()).toEqual(before);
  });

  it('records a single cancellation audit and history in the same transaction without private text', async () => {
    const reason = `cancel-private-${uuid()}`;
    const row = await pending(date(66), date(67), 'own', full, reason);
    const url = `${path()}/${row.id}/cancel`;
    const before = await shiftRows();
    const response = await call('own', 'POST', url, { version: 1 });
    expect(response.status, response.text).toBe(200);
    expect(json(response.text)).toMatchObject({ status: 'cancelled', version: 2, reason });
    const persisted = await requestRows(row.id);
    expect(persisted.history.filter((h) => h.to_status === 'cancelled')).toHaveLength(1);
    const cancelledAudit = persisted.audit.filter(
      (a) => a.object_id === row.id && a.action === 'shift_swap.cancelled',
    );
    expect(cancelledAudit).toEqual([
      expect.objectContaining({ after: { branchId: A, userId: row.userId } }),
    ]);
    const { request, ...effects } = persisted;
    expect(request).toMatchObject({ status: 'cancelled', version: 2 });
    expect(JSON.stringify(effects)).not.toContain(reason);
    expect(persisted.outbox.filter((e) => e.id === cancelledAudit[0]?.id)).toEqual([
      expect.objectContaining({
        event_type: 'audit.shift_swap.cancelled',
        payload: expect.objectContaining({
          object: { type: 'shift_swap', id: row.id },
          after: { branchId: A, userId: row.userId },
        }),
      }),
    ]);
    expect(codeOf(await call('own', 'POST', url, { version: 1 }))).toBe('409 VERSION_CONFLICT');
    expect(await requestRows(row.id)).toEqual(persisted);
    expect(await shiftRows()).toEqual(before);
  });
});
