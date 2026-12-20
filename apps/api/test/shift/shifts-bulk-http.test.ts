// S27-04a: PUT /branches/:id/shifts/bulk over real HTTP, RLS and fresh permissions.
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

type Key = 'owner' | 'manager' | 'none' | 'inactive' | 'revoked' | 'foreign';
let server: Server;
let tenant: string;
let foreignTenant: string;
let A: string;
let B: string;
let revocableRole: string;
let actors: Record<Key, SignedIn>;
let morning: string;
let afternoon: string;
let overlapping: string;
const week = Array.from({ length: 7 }, (_, i) => `2027-01-${String(4 + i).padStart(2, '0')}`);
const segs = {
  morning: [{ startsLocal: '08:00', endsLocal: '12:00' }],
  afternoon: [{ startsLocal: '13:00', endsLocal: '17:00' }],
  overlapping: [{ startsLocal: '10:00', endsLocal: '14:00' }],
};
const path = (branch = A) => `/branches/${branch}/shifts`;
const call = (key: Key, method: string, url: string, body?: unknown) =>
  send(
    server.port,
    method,
    `${key === 'foreign' ? 'foreign' : 'bulk'}.spa.localhost:${server.port}`,
    url,
    {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
const bulk = (body: unknown, key: Key = 'owner', branch = A) =>
  call(key, 'PUT', `${path(branch)}/bulk`, body);
const single = (user: string, date: string, version: number, templateIds: string[]) =>
  call('owner', 'PUT', `${path()}/${user}/${date}`, { version, templateIds });
const rows = async (from = week[0]!, to = week[6]!) => {
  const r = await call('owner', 'GET', `${path()}?from=${from}&to=${to}`);
  expect(r.status, r.text).toBe(200);
  return json(r.text).items as {
    userId: string;
    workDate: string;
    templateId: string | null;
    version: number;
  }[];
};
const counts = () =>
  withTenant(tenant, async (tx) => {
    const n = async (query: ReturnType<typeof sql>) =>
      (await tx.execute<{ n: number }>(query)).rows[0]!.n;
    return {
      shifts: await n(sql`SELECT count(*)::int AS n FROM shifts`),
      audits: await n(
        sql`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'shift.changed'`,
      ),
      outbox: await n(
        sql`SELECT count(*)::int AS n FROM outbox_events WHERE payload->>'type' = 'shift.notify'`,
      ),
    };
  });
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
const makeTemplate = async (name: string, segments: unknown, branch = A) => {
  const r = await call('owner', 'POST', `/branches/${branch}/shift-templates`, {
    name: `${name} ${uuid()}`,
    segments,
  });
  expect(r.status, r.text).toBe(201);
  return json(r.text).id as string;
};
const eligibleIds = () =>
  [actors.owner, actors.manager, actors.revoked].map((a) => a.userId).sort();

beforeAll(async () => {
  [tenant, foreignTenant] = [await createTestTenant(), await createTestTenant()];
  const entries: [Key, SignedIn][] = [];
  for (const key of ['owner', 'manager', 'none', 'inactive', 'revoked', 'foreign'] as const)
    entries.push([key, await signedIn(key === 'foreign' ? foreignTenant : tenant, `Bulk ${key}`)]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B, revocableRole] = [uuid(), uuid(), uuid()];
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: tenant, name: 'A' },
      { id: B, tenantId: tenant, name: 'B' },
    ]);
    const ids = await seedSystemRoles(tx, tenant);
    await tx
      .insert(roles)
      .values({ id: revocableRole, tenantId: tenant, name: `Revocable ${revocableRole}` });
    await tx.insert(rolePermissions).values([
      { tenantId: tenant, roleId: revocableRole, permissionKey: 'shift.view', scope: 'branch' },
      { tenantId: tenant, roleId: revocableRole, permissionKey: 'shift.manage', scope: 'branch' },
    ]);
    for (const [key, roleId, branchId] of [
      ['owner', ids.owner, null],
      ['manager', ids.manager, A],
      ['inactive', ids.manager, A],
      ['revoked', revocableRole, A],
    ] as const)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: tenant, userId: actors[key].userId, roleId, branchId });
    await tx.execute(
      sql`UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = ${actors.inactive.userId}::uuid`,
    );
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
  morning = await makeTemplate('Morning', segs.morning);
  afternoon = await makeTemplate('Afternoon', segs.afternoon);
  overlapping = await makeTemplate('Overlap', segs.overlapping);
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('bulk shift write HTTP', () => {
  it('applies to all eligible staff when userIds is omitted, one segment row per template', async () => {
    const r = await bulk({ dates: week, templateIds: [morning, afternoon] });
    expect(r.status, r.text).toBe(200);
    const body = json(r.text);
    const ids = eligibleIds();
    expect(body).toMatchObject({
      appliedCells: ids.length * 7,
      created: ids.length * 14,
      removed: 0,
    });
    const all = await rows();
    expect(all).toHaveLength(ids.length * 14);
    expect([...new Set(all.map((x) => x.userId))].sort()).toEqual(ids);
    expect(all.some((x) => x.userId === actors.inactive.userId)).toBe(false);
    expect(all.some((x) => x.userId === actors.none.userId)).toBe(false);
  });

  it('clears only selected cells, writes one bulk_clear audit and one notify', async () => {
    const before = await counts();
    const target = actors.manager.userId;
    const r = await bulk({ userIds: [target], dates: [week[0], week[2]], templateIds: [] });
    expect(r.status, r.text).toBe(200);
    expect(json(r.text)).toMatchObject({ appliedCells: 2, created: 0, removed: 4 });
    const left = await rows();
    expect(
      left.filter((x) => x.userId === target && [week[0], week[2]].includes(x.workDate)),
    ).toEqual([]);
    expect(left.filter((x) => x.userId === target)).toHaveLength(10);
    expect(left.filter((x) => x.userId !== target)).toHaveLength((eligibleIds().length - 1) * 14);
    const after = await counts();
    expect(after.audits).toBe(before.audits + 1);
    expect(after.outbox).toBe(before.outbox + 1);
    const last = (await audits()).at(-1)!.after;
    expect(last).toMatchObject({ mode: 'bulk_clear', createdCount: 0, removedCount: 4 });
    expect(JSON.stringify(last)).not.toContain(target);
  });

  it('overwrites a cell at version 3 with version 4 and stales single writes', async () => {
    const user = actors.owner.userId;
    const date = week[6]!;
    // The first test left version 1 on this cell; two single writes make versions 2 and 3.
    expect((await single(user, date, 1, [morning])).status).toBe(200);
    expect((await single(user, date, 2, [afternoon])).status).toBe(200);
    const current = (await rows(date, date)).filter((x) => x.userId === user);
    expect(current[0]!.version).toBe(3);
    const r = await bulk({ userIds: [user], dates: [date], templateIds: [morning] });
    expect(r.status, r.text).toBe(200);
    expect((await rows(date, date)).filter((x) => x.userId === user).map((x) => x.version)).toEqual(
      [4],
    );
    expect(codeOf(await single(user, date, 3, [afternoon]))).toBe('409 VERSION_CONFLICT');
  });

  it('is a no-op for already empty cells: no audit, outbox or notify', async () => {
    const before = await counts();
    const r = await bulk({
      userIds: [actors.owner.userId],
      dates: ['2027-03-01'],
      templateIds: [],
    });
    expect(r.status, r.text).toBe(200);
    expect(json(r.text)).toEqual({
      appliedCells: 1,
      created: 0,
      removed: 0,
      affectedAppointmentIds: [],
    });
    expect(await counts()).toEqual(before);
  });

  it('rolls everything back on overlap with another branch, and on templates overlapping each other', async () => {
    const user = actors.manager.userId;
    const date = '2027-02-01';
    await withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO shifts (id, tenant_id, branch_id, user_id, work_date, starts_at,
        ends_at, created_by, version) VALUES (${uuid()}::uuid, ${tenant}::uuid, ${B}::uuid,
        ${user}::uuid, ${date}::date, '2027-02-01T02:00:00Z', '2027-02-01T05:00:00Z',
        ${actors.owner.userId}::uuid, 1)`),
    );
    const before = await counts();
    const clash = await bulk({
      userIds: [actors.owner.userId, user],
      dates: [date, '2027-02-02'],
      templateIds: [morning],
    });
    expect(codeOf(clash)).toBe('409 SHIFT_OVERLAP');
    expect(json(clash.text).details).toEqual({ dates: [date] });
    expect(await counts()).toEqual(before);
    const selfOverlap = await bulk({ dates: ['2027-02-03'], templateIds: [morning, overlapping] });
    expect(codeOf(selfOverlap)).toBe('409 SHIFT_OVERLAP');
    expect(await counts()).toEqual(before);
  });

  it('rejects an archived template, other-branch template, ineligible user and malformed body', async () => {
    const archived = await makeTemplate('Archived', segs.morning);
    await withTenant(tenant, (tx) =>
      tx.execute(sql`UPDATE shift_templates SET status = 'archived' WHERE id = ${archived}::uuid`),
    );
    const before = await counts();
    const date = '2027-02-10';
    expect(codeOf(await bulk({ dates: [date], templateIds: [archived] }))).toBe(
      '422 TEMPLATE_ARCHIVED',
    );
    expect(
      codeOf(
        await bulk({
          dates: [date],
          templateIds: [await makeTemplate('Other', segs.morning, B)],
        }),
      ),
    ).toBe('404 NOT_FOUND');
    expect(
      codeOf(await bulk({ userIds: [actors.none.userId], dates: [date], templateIds: [] })),
    ).toBe('422 PERFORMER_NOT_ELIGIBLE');
    expect(
      codeOf(await bulk({ userIds: [actors.inactive.userId], dates: [date], templateIds: [] })),
    ).toBe('422 PERFORMER_NOT_ELIGIBLE');
    for (const bad of [
      {},
      { dates: [], templateIds: [] },
      { dates: [date] },
      { dates: [date], templateIds: [], x: 1 },
    ])
      expect(codeOf(await bulk(bad))).toBe('400 BAD_REQUEST');
    expect(await counts()).toEqual(before);
  });

  it('checks permission, scope, tenant and revocation before reading the body', async () => {
    const before = await counts();
    const body = { dates: ['2027-02-20'], templateIds: [morning] };
    expect(codeOf(await bulk(body, 'none'))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await bulk({ invalid: true }, 'none'))).toBe('403 PERMISSION_DENIED');
    for (const branch of [B, uuid(), 'bad'])
      expect(codeOf(await bulk({ invalid: true }, 'manager', branch))).toBe('404 NOT_FOUND');
    expect(codeOf(await bulk(body, 'foreign'))).toBe('404 NOT_FOUND');
    expect(await counts()).toEqual(before);
    const role = await call('owner', 'GET', `/roles/${revocableRole}`);
    const revoke = await call('owner', 'PATCH', `/roles/${revocableRole}`, {
      version: json(role.text).version,
      grants: [{ permission: 'shift.view', scope: 'branch' }],
    });
    expect(revoke.status, revoke.text).toBe(200);
    expect(codeOf(await bulk(body, 'revoked'))).toBe('403 PERMISSION_DENIED');
    expect(await counts()).toEqual(before);
  });

  it('keeps PII out of audit and outbox payloads', async () => {
    const user = actors.owner.userId;
    const r = await bulk({ userIds: [user], dates: ['2027-02-25'], templateIds: [afternoon] });
    expect(r.status, r.text).toBe(200);
    const text = JSON.stringify((await audits()).at(-1)!.after);
    expect(text).not.toContain(user);
    expect(text).not.toContain('Bulk owner');
    const outbox = await withTenant(tenant, async (tx) =>
      JSON.stringify(
        (
          await tx.execute(
            sql`SELECT payload FROM outbox_events WHERE payload->>'type' = 'shift.notify' ORDER BY id DESC LIMIT 1`,
          )
        ).rows,
      ),
    );
    expect(outbox).not.toContain('Bulk owner');
  });

  it('returns affected appointments only with use_shifts enabled', async () => {
    const [appointment, service, customer] = [uuid(), uuid(), uuid()];
    const user = actors.owner.userId;
    const date = '2027-03-10';
    expect((await bulk({ userIds: [user], dates: [date], templateIds: [morning] })).status).toBe(
      200,
    );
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
      await tx.execute(
        sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES (${tenant}::uuid, ${A}::uuid, ${user}::uuid) ON CONFLICT DO NOTHING`,
      );
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id,
        starts_at, ends_at, blocked_until, status, source, created_by) VALUES (${appointment}::uuid, ${tenant}::uuid,
        ${customer}::uuid, ${A}::uuid, ${service}::uuid, ${user}::uuid,
        '2027-03-10T01:00:00Z', '2027-03-10T01:30:00Z', '2027-03-10T01:35:00Z', 'confirmed', 'staff', ${user}::uuid)`);
    });
    const cleared = await bulk({ userIds: [user], dates: [date], templateIds: [] });
    expect(json(cleared.text).affectedAppointmentIds).toEqual([appointment]);
    await withTenant(tenant, (tx) =>
      tx.execute(
        sql`UPDATE branch_booking_settings SET use_shifts = false WHERE branch_id = ${A}::uuid`,
      ),
    );
    const restored = await bulk({ userIds: [user], dates: [date], templateIds: [morning] });
    expect(restored.status, restored.text).toBe(200);
    expect(json(restored.text).affectedAppointmentIds).toEqual([]);
    expect((await rows(date, date)).filter((x) => x.userId === user)).toHaveLength(1);
  });

  it('does not fail or over-report for far-apart and non-contiguous dates', async () => {
    const [appointment, service, customer] = [uuid(), uuid(), uuid()];
    const user = actors.owner.userId;
    await withTenant(tenant, async (tx) => {
      await tx.execute(sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, use_shifts)
        VALUES (${tenant}::uuid, ${A}::uuid, true) ON CONFLICT (tenant_id, branch_id) DO UPDATE SET use_shifts = true`);
      await tx.execute(
        sql`INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES (${service}::uuid, ${tenant}::uuid, 'Gap', 30)`,
      );
      await tx.execute(
        sql`INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES (${tenant}::uuid, ${A}::uuid, ${service}::uuid)`,
      );
      await tx.execute(
        sql`INSERT INTO customers (id, tenant_id, source) VALUES (${customer}::uuid, ${tenant}::uuid, 'manual')`,
      );
      await tx.execute(
        sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES (${tenant}::uuid, ${A}::uuid, ${user}::uuid) ON CONFLICT DO NOTHING`,
      );
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id,
        starts_at, ends_at, blocked_until, status, source, created_by) VALUES (${appointment}::uuid, ${tenant}::uuid,
        ${customer}::uuid, ${A}::uuid, ${service}::uuid, ${user}::uuid,
        '2027-05-07T01:00:00Z', '2027-05-07T01:30:00Z', '2027-05-07T01:35:00Z', 'confirmed', 'staff', ${user}::uuid)`);
    });
    const far = await bulk({
      userIds: [user],
      dates: ['2027-01-04', '2028-06-01'],
      templateIds: [morning],
    });
    expect(far.status, far.text).toBe(200);
    expect(json(far.text).affectedAppointmentIds).toEqual([]);
    // Appointment on 2027-05-07 sits in the gap between the two selected outer dates.
    const outer = await bulk({
      userIds: [user],
      dates: ['2027-05-03', '2027-05-10'],
      templateIds: [morning],
    });
    expect(outer.status, outer.text).toBe(200);
    expect(json(outer.text).affectedAppointmentIds).toEqual([]);
    const own = await bulk({ userIds: [user], dates: ['2027-05-07'], templateIds: [morning] });
    expect(own.status, own.text).toBe(200);
    const ownClear = await bulk({ userIds: [user], dates: ['2027-05-07'], templateIds: [] });
    expect(ownClear.status, ownClear.text).toBe(200);
    expect(json(ownClear.text).affectedAppointmentIds).toEqual([appointment]);
  });

  it('serializes parallel bulk calls on the same staff without deadlock', async () => {
    const dates = ['2027-04-05', '2027-04-06'];
    const results = await Promise.all([
      bulk({ dates, templateIds: [morning] }),
      bulk({ dates, templateIds: [afternoon] }),
      bulk({ userIds: [actors.owner.userId, actors.manager.userId], dates, templateIds: [] }),
    ]);
    for (const r of results) expect(r.status, r.text).toBe(200);
  });
});
