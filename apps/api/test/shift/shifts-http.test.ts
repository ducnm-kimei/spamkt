// S5-05b: real HTTP, RLS and fresh permissions; no mocked persistence or locks.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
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

type Key = 'owner' | 'manager' | 'none' | 'own' | 'revoked' | 'foreign';
type Row = {
  id: string;
  userId: string;
  workDate: string;
  templateId: string | null;
  startsAt: string;
  endsAt: string;
  version: number;
};
let server: Server;
let tenant: string;
let foreignTenant: string;
let A: string;
let B: string;
let role: string;
let actors: Record<Key, SignedIn>;
let full: string;
const date = '2026-11-23'; // Monday.
const segments = [
  { startsLocal: '08:00', endsLocal: '12:00' },
  { startsLocal: '13:00', endsLocal: '17:00' },
];
const path = (branch = A) => `/branches/${branch}/shifts`;
const day = (user = actors.own.userId, workDate = date, branch = A) =>
  `${path(branch)}/${user}/${workDate}`;
const call = (key: Key, method: string, url: string, body?: unknown) =>
  send(
    server.port,
    method,
    `${key === 'foreign' ? 'foreign' : 'roster'}.spa.localhost:${server.port}`,
    url,
    {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
const put = (
  workDate: string,
  version = 0,
  templateId: string | null | readonly string[] = full,
  branch = A,
  user = actors.own.userId,
) =>
  call('owner', 'PUT', day(user, workDate, branch), {
    version,
    templateIds:
      templateId === null ? [] : typeof templateId === 'string' ? [templateId] : templateId,
  });
const list = async (key: Key = 'owner', branch = A, from = '2026-11-01', to = '2026-12-31') => {
  const r = await call(key, 'GET', `${path(branch)}?from=${from}&to=${to}`);
  expect(r.status, r.text).toBe(200);
  return json(r.text).items as Row[];
};
const audits = () =>
  withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute<{ after: Record<string, unknown> }>(
          sql`SELECT after FROM audit_logs WHERE action = 'shift.changed' AND object_id = ${A}::uuid ORDER BY created_at, id`,
        )
      ).rows,
  );
const template = async (branch = A) => {
  const r = await call('owner', 'POST', `/branches/${branch}/shift-templates`, {
    name: `Full ${uuid()}`,
    segments,
  });
  expect(r.status, r.text).toBe(201);
  return json(r.text).id as string;
};

beforeAll(async () => {
  [tenant, foreignTenant] = [await createTestTenant(), await createTestTenant()];
  const entries: [Key, SignedIn][] = [];
  for (const key of ['owner', 'manager', 'none', 'own', 'revoked', 'foreign'] as const)
    entries.push([
      key,
      await signedIn(key === 'foreign' ? foreignTenant : tenant, `Roster ${key}`),
    ]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B, role] = [uuid(), uuid(), uuid()];
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: tenant, name: 'A' },
      { id: B, tenantId: tenant, name: 'B' },
    ]);
    const ids = await seedSystemRoles(tx, tenant);
    const ownRole = uuid();
    await tx.insert(roles).values([
      { id: role, tenantId: tenant, name: `Revocable ${role}` },
      { id: ownRole, tenantId: tenant, name: `Own ${ownRole}` },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId: tenant, roleId: role, permissionKey: 'shift.view', scope: 'branch' },
      { tenantId: tenant, roleId: role, permissionKey: 'shift.manage', scope: 'branch' },
      { tenantId: tenant, roleId: ownRole, permissionKey: 'shift.view', scope: 'own' },
    ]);
    for (const [key, roleId, branchId] of [
      ['owner', ids.owner, null],
      ['manager', ids.manager, A],
      ['own', ownRole, null],
      ['revoked', role, A],
    ] as const)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: tenant, userId: actors[key].userId, roleId, branchId });
    for (const branch of [A, B])
      for (const key of ['own', 'manager'] as const)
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
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('shift roster HTTP', () => {
  const routes = ['GET', 'PUT', 'POST'] as const;
  const url = (method: (typeof routes)[number], branch = A) =>
    method === 'GET'
      ? `${path(branch)}?from=${date}&to=${date}`
      : method === 'PUT'
        ? day(actors.own.userId, '2026-11-24', branch)
        : `${path(branch)}/copy-week`;
  const body = (method: (typeof routes)[number]) =>
    method === 'PUT'
      ? { version: 0, templateIds: [] }
      : { sourceWeekStart: '2026-11-02', repeatWeeks: 1, userId: actors.own.userId };
  it.each(routes)('%s checks permission, branch and tenant before body parsing', async (method) => {
    expect(codeOf(await call('none', method, url(method), body(method)))).toBe(
      '403 PERMISSION_DENIED',
    );
    for (const branch of [B, uuid(), 'bad'])
      expect(codeOf(await call('manager', method, url(method, branch), { invalid: true }))).toBe(
        '404 NOT_FOUND',
      );
    expect(codeOf(await call('foreign', method, url(method), body(method)))).toBe('404 NOT_FOUND');
    const r = await call('manager', method, url(method), body(method));
    expect(r.status, r.text).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
  });
  it.each(routes)('%s rejects a revoked grant using the same token', async (method) => {
    const r = await call('owner', 'GET', `/roles/${role}`);
    const grant = await call('owner', 'PATCH', `/roles/${role}`, {
      version: json(r.text).version,
      grants: [
        { permission: 'shift.view', scope: 'branch' },
        { permission: 'shift.manage', scope: 'branch' },
      ],
    });
    expect(grant.status, grant.text).toBe(200);
    expect((await call('revoked', method, url(method), body(method))).status).toBe(200);
    const revoke = await call('owner', 'PATCH', `/roles/${role}`, {
      version: json(grant.text).version,
      grants: [],
    });
    expect(revoke.status, revoke.text).toBe(200);
    expect(codeOf(await call('revoked', method, url(method), body(method)))).toBe(
      '403 PERMISSION_DENIED',
    );
  });
  it('sets all segments atomically, increments day version and rejects stale writers', async () => {
    const first = await put(date);
    expect(first.status, first.text).toBe(200);
    expect(json(first.text)).toEqual({ version: 1, affectedAppointmentIds: [] });
    const rows = (await list()).filter((r) => r.workDate === date);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.version === 1 && r.templateId === full)).toBe(true);
    const second = await put(date, 1);
    expect(json(second.text)).toEqual({ version: 2, affectedAppointmentIds: [] });
    expect(codeOf(await put(date, 1))).toBe('409 VERSION_CONFLICT');
    expect((await list()).filter((r) => r.workDate === date).every((r) => r.version === 2)).toBe(
      true,
    );
  });
  it('saves several templates with their own rows and one day version', async () => {
    const morning = await call('owner', 'POST', `/branches/${A}/shift-templates`, {
      name: `Morning ${uuid()}`,
      segments: [{ startsLocal: '08:00', endsLocal: '12:00' }],
    });
    const afternoon = await call('owner', 'POST', `/branches/${A}/shift-templates`, {
      name: `Afternoon ${uuid()}`,
      segments: [{ startsLocal: '13:00', endsLocal: '17:00' }],
    });
    expect(morning.status, morning.text).toBe(201);
    expect(afternoon.status, afternoon.text).toBe(201);
    const morningId = json(morning.text).id as string;
    const afternoonId = json(afternoon.text).id as string;
    const workDate = '2027-04-12';
    const response = await put(workDate, 0, [morningId, afternoonId]);
    expect(response.status, response.text).toBe(200);
    expect(json(response.text)).toEqual({ version: 1, affectedAppointmentIds: [] });
    const rows = (await list('owner', A, workDate, workDate)).filter(
      (r) => r.workDate === workDate,
    );
    expect(rows.map((r) => [r.templateId, r.version])).toEqual([
      [morningId, 1],
      [afternoonId, 1],
    ]);
  });
  it('rejects overlapping templates before replacing the day', async () => {
    const morning = await call('owner', 'POST', `/branches/${A}/shift-templates`, {
      name: `Overlap morning ${uuid()}`,
      segments: [{ startsLocal: '08:00', endsLocal: '12:00' }],
    });
    const overlap = await call('owner', 'POST', `/branches/${A}/shift-templates`, {
      name: `Overlap later ${uuid()}`,
      segments: [{ startsLocal: '11:00', endsLocal: '15:00' }],
    });
    expect(morning.status, morning.text).toBe(201);
    expect(overlap.status, overlap.text).toBe(201);
    const workDate = '2027-04-13';
    const response = await put(workDate, 0, [
      String(json(morning.text).id),
      String(json(overlap.text).id),
    ]);
    expect(codeOf(response)).toBe('409 SHIFT_OVERLAP');
    expect(json(response.text).details).toEqual({ dates: [workDate] });
    expect(
      (await list('owner', A, workDate, workDate)).filter((r) => r.workDate === workDate),
    ).toEqual([]);
  });
  it('filters own view and forbids own writes', async () => {
    expect((await put('2026-11-25', 0, full, A, actors.manager.userId)).status).toBe(200);
    const own = await list('own', A.toUpperCase());
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((r) => r.userId === actors.own.userId)).toBe(true);
    for (const method of ['PUT', 'POST'] as const)
      expect(codeOf(await call('own', method, url(method), body(method)))).toBe(
        '403 PERMISSION_DENIED',
      );
  });
  it('keeps own filtering at B when a broader shift.view grant only covers A', async () => {
    const broad = uuid();
    const bTemplate = await template(B);
    expect((await put('2026-12-20', 0, bTemplate, B)).status).toBe(200);
    // The manager already holds a role at A; add a B role for this fixture.
    await withTenant(tenant, async (tx) => {
      await tx.insert(roles).values({ id: broad, tenantId: tenant, name: `Broad ${broad}` });
      await tx.insert(rolePermissions).values({
        tenantId: tenant,
        roleId: broad,
        permissionKey: 'shift.view',
        scope: 'branch',
      });
      await tx.insert(userBranchRoles).values([
        { tenantId: tenant, userId: actors.own.userId, roleId: broad, branchId: A },
        { tenantId: tenant, userId: actors.manager.userId, roleId: broad, branchId: B },
      ]);
    });
    try {
      expect((await put('2026-12-20', 0, bTemplate, B, actors.manager.userId)).status).toBe(200);
      const own = await list('own', B);
      expect(own.length).toBeGreaterThan(0);
      expect(own.every((r) => r.userId === actors.own.userId)).toBe(true);
    } finally {
      await withTenant(tenant, (tx) =>
        tx.execute(sql`DELETE FROM user_branch_roles WHERE role_id = ${broad}::uuid`),
      );
    }
  });
  it('clears a day and keeps empty version-zero clears unaudited', async () => {
    expect((await put('2026-11-26')).status).toBe(200);
    expect(json((await put('2026-11-26', 1, null)).text)).toEqual({
      version: 0,
      affectedAppointmentIds: [],
    });
    const before = await audits();
    expect((await put('2026-11-26', 0, null)).status).toBe(200);
    expect(await audits()).toEqual(before);
    expect((await list()).some((r) => r.workDate === '2026-11-26')).toBe(false);
  });
  it('rejects foreign/unknown and archived templates without mutation', async () => {
    const other = await template(B);
    for (const id of [other, uuid()])
      expect(codeOf(await put('2026-11-27', 0, id))).toBe('404 NOT_FOUND');
    const archived = await template();
    const r = await call('owner', 'PUT', `/branches/${A}/shift-templates/${archived}`, {
      version: 1,
      name: `Archived ${archived}`,
      status: 'archived',
      segments,
    });
    expect(r.status, r.text).toBe(200);
    expect(codeOf(await put('2026-11-27', 0, archived))).toBe('422 TEMPLATE_ARCHIVED');
  });
  it('rejects duplicate template ids in a request', async () => {
    expect(
      codeOf(
        await call('owner', 'PUT', day(actors.own.userId, '2027-04-14'), {
          version: 0,
          templateIds: [full, full.toUpperCase()],
        }),
      ),
    ).toBe('400 BAD_REQUEST');
  });
  it('requires active staff and a branch role; performer status no longer gates shifts', async () => {
    const noRole = await signedIn(tenant, 'No branch role');
    await withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${tenant}::uuid, ${A}::uuid, ${noRole.userId}::uuid)`),
    );
    expect(codeOf(await put('2026-11-27', 0, null, A, noRole.userId))).toBe(
      '422 PERFORMER_NOT_ELIGIBLE',
    );
    await withTenant(tenant, (tx) =>
      tx.execute(sql`UPDATE branch_performers SET status = 'inactive'
        WHERE branch_id = ${A}::uuid AND user_id = ${actors.own.userId}::uuid`),
    );
    try {
      const cleared = await put('2026-11-27', 0, null);
      expect(cleared.status, cleared.text).toBe(200);
      expect(json(cleared.text)).toEqual({ version: 0, affectedAppointmentIds: [] });
    } finally {
      await withTenant(tenant, (tx) =>
        tx.execute(sql`UPDATE branch_performers SET status = 'active'
          WHERE branch_id = ${A}::uuid AND user_id = ${actors.own.userId}::uuid`),
      );
    }
    await withTenant(tenant, (tx) =>
      tx.execute(sql`UPDATE users SET status = 'disabled', disabled_at = now()
        WHERE id = ${actors.own.userId}::uuid`),
    );
    try {
      expect(codeOf(await put('2026-11-27', 0, null))).toBe('422 PERFORMER_NOT_ELIGIBLE');
    } finally {
      await withTenant(tenant, (tx) =>
        tx.execute(sql`UPDATE users SET status = 'active', disabled_at = NULL
          WHERE id = ${actors.own.userId}::uuid`),
      );
    }
  });
  it('reports tenant-wide overlap dates and rolls back a replacement', async () => {
    const other = await template(B);
    const before = await list();
    const r = await put(date, 0, other, B);
    expect(codeOf(r)).toBe('409 SHIFT_OVERLAP');
    expect(json(r.text).details).toEqual({ dates: [date] });
    expect(await list()).toEqual(before);
    expect((await list('owner', B)).filter((r) => r.workDate === date)).toEqual([]);
  });
  it.each(['archived', 'active'] as const)(
    'copies two weeks with preserved hours and only keeps an active template link (%s)',
    async (status) => {
      const templateId = await template();
      const sourceWeekStart = status === 'archived' ? '2027-01-04' : '2027-02-01';
      const dates = Array.from({ length: 21 }, (_, i) =>
        new Date(Date.parse(sourceWeekStart) + i * 86_400_000).toISOString().slice(0, 10),
      );
      for (const workDate of dates.slice(0, 7)) {
        const r = await put(workDate, 0, templateId);
        expect(r.status, r.text).toBe(200);
      }
      if (status === 'archived') {
        const r = await call('owner', 'PUT', `/branches/${A}/shift-templates/${templateId}`, {
          version: 1,
          name: `Archived ${templateId}`,
          status,
          segments,
        });
        expect(r.status, r.text).toBe(200);
      }
      const r = await call('owner', 'POST', `${path()}/copy-week`, {
        sourceWeekStart,
        repeatWeeks: 2,
        userId: actors.own.userId,
      });
      expect(r.status, r.text).toBe(200);
      expect(json(r.text)).toEqual({ created: 28, skipped: [], affectedAppointmentIds: [] });
      const copiedDates = dates.slice(7);
      const copied = await withTenant(
        tenant,
        async (tx) =>
          (
            await tx.execute<{
              workDate: string;
              templateId: string | null;
              startsLocal: string;
              endsLocal: string;
            }>(
              sql`SELECT work_date::text AS "workDate", template_id::text AS "templateId",
            to_char(starts_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'HH24:MI') AS "startsLocal",
            to_char(ends_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'HH24:MI') AS "endsLocal"
            FROM shifts WHERE branch_id = ${A}::uuid AND user_id = ${actors.own.userId}::uuid
              AND work_date = ANY(${sql.param(copiedDates)}::date[])
            ORDER BY work_date, starts_at`,
            )
          ).rows,
      );
      expect(copied).toEqual(
        copiedDates.flatMap((workDate) =>
          segments.map((segment) => ({
            workDate,
            templateId: status === 'active' ? templateId : null,
            ...segment,
          })),
        ),
      );
    },
  );
  it('copies weeks and preserves occupied dates across the tenant', async () => {
    const other = await template(B);
    expect((await put('2026-12-07', 0, other, B)).status).toBe(200);
    const before = await list('owner', B);
    const r = await call('owner', 'POST', `${path()}/copy-week`, {
      sourceWeekStart: date,
      repeatWeeks: 2,
      userId: actors.own.userId,
    });
    expect(r.status, r.text).toBe(200);
    expect(json(r.text)).toMatchObject({
      created: 2,
      skipped: [{ userId: actors.own.userId, workDate: '2026-12-07', reason: 'already_has_shift' }],
      affectedAppointmentIds: [],
    });
    expect(await list('owner', B)).toEqual(before);
    expect(
      (await list()).filter((r) => r.workDate === '2026-11-30').every((r) => r.templateId === full),
    ).toBe(true);
    const again = await call('owner', 'POST', `${path()}/copy-week`, {
      sourceWeekStart: date,
      repeatWeeks: 2,
      userId: actors.own.userId,
    });
    expect(json(again.text).created).toBe(0);
    expect(json(again.text).skipped).toHaveLength(2);
  });
  it('copies all eligible branch staff and audits ids, counts and dates', async () => {
    const r = await call('owner', 'POST', `${path()}/copy-week`, {
      sourceWeekStart: date,
      repeatWeeks: 1,
    });
    expect(r.status, r.text).toBe(200);
    expect(
      (await list()).some((r) => r.userId === actors.manager.userId && r.workDate === '2026-12-02'),
    ).toBe(true);
    for (const row of await audits()) {
      expect(
        Object.keys(row.after).every((k) =>
          [
            'mode',
            'createdCount',
            'removedCount',
            'skippedCount',
            'affectedCount',
            'fromDate',
            'toDate',
            'userId',
          ].includes(k),
        ),
      ).toBe(true);
      expect([
        'set',
        'clear',
        'copy_week',
        'repeat_weeks',
        'swap',
        'bulk_set',
        'bulk_clear',
      ]).toContain(row.after.mode);
    }
    expect((await audits()).at(-1)!.after).toMatchObject({
      mode: 'copy_week',
      createdCount: 2,
      removedCount: 0,
    });
  });
  it('rejects malformed paths, bodies and list windows', async () => {
    for (const suffix of [
      `bad/${date}`,
      `${actors.own.userId}/2026-02-30`,
      `${actors.own.userId}/bad`,
    ])
      expect(
        codeOf(await call('owner', 'PUT', `${path()}/${suffix}`, { version: 0, templateIds: [] })),
      ).toBe('404 NOT_FOUND');
    for (const extra of [
      { version: -1 },
      { version: 2147483648 },
      { templateIds: ['bad'] },
      { tenantId: tenant },
    ])
      expect(
        codeOf(await call('owner', 'PUT', day(), { version: 0, templateIds: [], ...extra })),
      ).toBe('400 BAD_REQUEST');
    for (const extra of [
      { repeatWeeks: 0 },
      { repeatWeeks: 13 },
      { sourceWeekStart: '2026-11-24' },
      { userId: 'bad' },
      { tenantId: tenant },
    ])
      expect(
        codeOf(
          await call('owner', 'POST', `${path()}/copy-week`, {
            sourceWeekStart: date,
            repeatWeeks: 1,
            ...extra,
          }),
        ),
      ).toBe('400 BAD_REQUEST');
    for (const query of [
      'from=2026-11-24&to=2026-11-23',
      'from=2026-01-01&to=2026-03-04',
      'from=2026-02-30&to=2026-03-01',
      'from=bad&to=bad',
    ])
      expect(codeOf(await call('owner', 'GET', `${path()}?${query}`))).toBe('400 BAD_REQUEST');
  });
  it('warns about affected appointments only with use_shifts enabled', async () => {
    const appointment = uuid(),
      service = uuid(),
      customer = uuid();
    expect((await put('2026-12-10')).status).toBe(200);
    await withTenant(tenant, async (tx) => {
      await tx.execute(sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, use_shifts)
        VALUES (${tenant}::uuid, ${A}::uuid, true) ON CONFLICT (tenant_id, branch_id) DO UPDATE SET use_shifts = true`);
      await tx.execute(
        sql`INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES (${service}::uuid, ${tenant}::uuid, 'Treatment', 30)`,
      );
      await tx.execute(
        sql`INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES (${tenant}::uuid, ${A}::uuid, ${service}::uuid)`,
      );
      await tx.execute(
        sql`INSERT INTO customers (id, tenant_id, source) VALUES (${customer}::uuid, ${tenant}::uuid, 'manual')`,
      );
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id,
        starts_at, ends_at, blocked_until, status, source, created_by) VALUES (${appointment}::uuid, ${tenant}::uuid,
        ${customer}::uuid, ${A}::uuid, ${service}::uuid, ${actors.own.userId}::uuid,
        '2026-12-10T01:00:00Z', '2026-12-10T01:30:00Z', '2026-12-10T01:35:00Z', 'confirmed', 'staff', ${actors.owner.userId}::uuid)`);
    });
    const cleared = await put('2026-12-10', 1, null);
    expect(cleared.status, cleared.text).toBe(200);
    expect(json(cleared.text).affectedAppointmentIds).toEqual([appointment]);
    const restored = await put('2026-12-10', 0, full, A.toUpperCase());
    expect(restored.status, restored.text).toBe(200);
    expect(json(restored.text).affectedAppointmentIds).toEqual([]);
    await withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO time_off_requests
      (id, tenant_id, branch_id, user_id, starts_at, ends_at, status, requested_by, decided_by, decided_at)
      VALUES (${uuid()}::uuid, ${tenant}::uuid, ${B}::uuid, ${actors.own.userId}::uuid,
        '2026-12-10T01:00:00Z', '2026-12-10T02:00:00Z', 'approved', ${actors.owner.userId}::uuid,
        ${actors.owner.userId}::uuid, now())`),
    );
    expect(json((await put('2026-12-10', 1)).text).affectedAppointmentIds).toEqual([appointment]);
    await withTenant(tenant, (tx) =>
      tx.execute(
        sql`UPDATE branch_booking_settings SET use_shifts = false WHERE branch_id = ${A}::uuid`,
      ),
    );
    expect(json((await put('2026-12-10', 2, null)).text).affectedAppointmentIds).toEqual([]);
    const additional = Array.from({ length: 205 }, () => uuid());
    await withTenant(tenant, async (tx) => {
      await tx.execute(
        sql`UPDATE branch_booking_settings SET use_shifts = true WHERE branch_id = ${A}::uuid`,
      );
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id,
        starts_at, ends_at, blocked_until, status, source, created_by)
        SELECT id, ${tenant}::uuid, ${customer}::uuid, ${A}::uuid, ${service}::uuid, ${actors.own.userId}::uuid,
          '2026-12-10T01:00:00Z'::timestamptz, '2026-12-10T01:30:00Z'::timestamptz,
          '2026-12-10T01:35:00Z'::timestamptz, 'confirmed', 'staff', ${actors.owner.userId}::uuid
        FROM unnest(${sql.param(additional)}::uuid[]) AS ids(id)`);
    });
    const capped = await put('2026-12-10');
    expect(capped.status, capped.text).toBe(200);
    const ids = json(capped.text).affectedAppointmentIds as string[];
    expect(ids).toHaveLength(200);
    expect(ids.every((id) => [appointment, ...additional].includes(id))).toBe(true);
    expect((await audits()).at(-1)!.after.affectedCount).toBe(206);
  });
  it('falls back to the weekly schedule when a day exception is cleared', async () => {
    const appointment = uuid(),
      service = uuid(),
      customer = uuid(),
      weeklyTemplate = uuid(),
      morningTemplate = uuid();
    const workDate = '2027-03-01';
    await withTenant(tenant, async (tx) => {
      await tx.execute(
        sql`UPDATE branch_booking_settings SET use_shifts=true WHERE branch_id=${A}`,
      );
      await tx.execute(sql`INSERT INTO shift_templates(id,tenant_id,branch_id,name) VALUES
        (${weeklyTemplate},${tenant},${A},'Weekly full day'),
        (${morningTemplate},${tenant},${A},'Day exception morning')`);
      await tx.execute(sql`INSERT INTO shift_template_segments
        (id,tenant_id,template_id,branch_id,position,starts_local,ends_local) VALUES
        (${uuid()},${tenant},${weeklyTemplate},${A},1,'08:00','20:00'),
        (${uuid()},${tenant},${morningTemplate},${A},1,'08:00','12:00')`);
      await tx.execute(sql`INSERT INTO staff_weekly_schedules
        (id,tenant_id,branch_id,user_id,weekday,template_id)
        SELECT gen_random_uuid(),${tenant},${A},${actors.own.userId},n,${weeklyTemplate}
        FROM generate_series(1,7) n`);
      await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes)
        VALUES (${service},${tenant},'Weekly fallback treatment',30)`);
      await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
        VALUES (${tenant},${A},${service})`);
      await tx.execute(sql`INSERT INTO customers(id,tenant_id,source)
        VALUES (${customer},${tenant},'manual')`);
      await tx.execute(sql`INSERT INTO appointments
        (id,tenant_id,branch_id,customer_id,service_id,performer_user_id,
          starts_at,ends_at,blocked_until,status,source,created_by)
        VALUES (${appointment},${tenant},${A},${customer},${service},${actors.own.userId},
          '2027-03-01T08:00:00Z','2027-03-01T08:30:00Z','2027-03-01T08:35:00Z',
          'confirmed','staff',${actors.owner.userId})`);
    });
    const restricted = await put(workDate, 0, morningTemplate);
    expect(restricted.status, restricted.text).toBe(200);
    expect(json(restricted.text).affectedAppointmentIds).toEqual([appointment]);
    const cleared = await put(workDate, 1, null);
    expect(cleared.status, cleared.text).toBe(200);
    expect(json(cleared.text).affectedAppointmentIds).toEqual([]);
  });
});
