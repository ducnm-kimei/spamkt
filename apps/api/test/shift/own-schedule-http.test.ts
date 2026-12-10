// S16-08a: GET /me/schedule returns only the caller's own effective schedule and leave.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { utcMsToLocal } from '@spamkt/shared';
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

const KEYS = [
  'owner',
  'own',
  'colleague',
  'moved',
  'crossed',
  'registerOnly',
  'revoked',
  'empty',
  'foreign',
] as const;
type Key = (typeof KEYS)[number];
type Day = {
  date: string;
  branchId: string;
  source: 'exception' | 'weekly';
  segments: { startsAt: string; endsAt: string }[];
};
type TimeOff = { id: string; branchId: string; status: string; allDay: boolean };
type Schedule = { days: Day[]; timeOff: TimeOff[] };

const CANARY = 'own-schedule-reason-canary-7Q';
const DECISION_CANARY = 'own-schedule-decision-canary-9Z';
let server: Server;
let tenant: string;
let foreignTenant: string;
let A: string;
let B: string;
let revocableRole: string;
let actors: Record<Key, SignedIn>;
const timeOffIds: Record<string, string> = {};
let colleagueTimeOff: string;
let crossedTimeOff: string;

const addDays = (date: string, days: number) =>
  new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
const today = utcMsToLocal(Date.now()).date;
// A Monday at least a week ahead: weekdays of the range are then fixed.
const MON = addDays(today, 7 + ((8 - new Date(Date.parse(today)).getUTCDay()) % 7));
const SUN = addDays(MON, 6);
// Asia/Ho_Chi_Minh is UTC+7 with no DST: local hh:00 on `date` is (hh-7):00Z.
const at = (date: string, hour: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + (hour - 7) * 3_600_000).toISOString();
const weeklyDay = (date: string, branchId: string): Day => ({
  date,
  branchId,
  source: 'weekly',
  segments: [{ startsAt: at(date, 8), endsAt: at(date, 20) }],
});

const call = (key: Key, method: string, path: string, body?: unknown) =>
  send(
    server.port,
    method,
    `${key === 'foreign' ? 'foreign' : 'mysched'}.spa.localhost:${server.port}`,
    path,
    {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
const schedulePath = (from = MON, to = SUN) => `/me/schedule?from=${from}&to=${to}`;
const read = async (key: Key) => {
  const response = await call(key, 'GET', schedulePath());
  expect(response.status, response.text).toBe(200);
  return { text: response.text, body: json(response.text) as Schedule };
};

beforeAll(async () => {
  [tenant, foreignTenant] = [await createTestTenant(), await createTestTenant()];
  const entries: [Key, SignedIn][] = [];
  for (const key of KEYS)
    entries.push([
      key,
      await signedIn(key === 'foreign' ? foreignTenant : tenant, `Schedule ${key}`),
    ]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  const [ownRole, registerRole, full, fullB] = [uuid(), uuid(), uuid(), uuid()];
  [A, B, revocableRole] = [uuid(), uuid(), uuid()];

  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: tenant, name: 'A' },
      { id: B, tenantId: tenant, name: 'B' },
    ]);
    const ids = await seedSystemRoles(tx, tenant);
    await tx.insert(roles).values([
      { id: ownRole, tenantId: tenant, name: `Own schedule ${ownRole}` },
      { id: registerRole, tenantId: tenant, name: `Register only ${registerRole}` },
      { id: revocableRole, tenantId: tenant, name: `Revocable ${revocableRole}` },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId: tenant, roleId: ownRole, permissionKey: 'shift.view', scope: 'own' },
      { tenantId: tenant, roleId: ownRole, permissionKey: 'shift.register', scope: 'own' },
      { tenantId: tenant, roleId: registerRole, permissionKey: 'shift.register', scope: 'own' },
      { tenantId: tenant, roleId: revocableRole, permissionKey: 'shift.view', scope: 'own' },
    ]);
    for (const [key, roleId, branchId] of [
      ['owner', ids.owner, null],
      ['own', ownRole, A],
      ['colleague', ownRole, A],
      ['moved', ownRole, B],
      ['crossed', ownRole, B],
      ['registerOnly', registerRole, A],
      ['revoked', revocableRole, A],
      ['empty', ownRole, A],
    ] as const)
      await tx.insert(userBranchRoles).values({
        tenantId: tenant,
        userId: actors[key].userId,
        roleId,
        branchId,
      });
    for (const [key, branchId] of [
      ['own', A],
      ['colleague', A],
      ['moved', A],
      ['moved', B],
      ['crossed', B],
    ] as const)
      await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
        VALUES (${tenant}::uuid, ${branchId}::uuid, ${actors[key].userId}::uuid)`);
    for (const branchId of [A, B])
      await tx.execute(sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, use_shifts)
        VALUES (${tenant}::uuid, ${branchId}::uuid, true)`);
    await tx.execute(sql`INSERT INTO shift_templates (id, tenant_id, branch_id, name) VALUES
      (${full}::uuid, ${tenant}::uuid, ${A}::uuid, 'Full day'),
      (${fullB}::uuid, ${tenant}::uuid, ${B}::uuid, 'Full day')`);
    for (const [templateId, branchId] of [
      [full, A],
      [fullB, B],
    ] as const)
      await tx.execute(sql`INSERT INTO shift_template_segments
        (id, tenant_id, branch_id, template_id, position, starts_local, ends_local)
        VALUES (${uuid()}::uuid, ${tenant}::uuid, ${branchId}::uuid, ${templateId}::uuid,
          1, '08:00', '20:00')`);
    const weekly = (key: Key, branchId: string, templateId: string, from: number, to: number) =>
      tx.execute(sql`INSERT INTO staff_weekly_schedules
        (id, tenant_id, branch_id, user_id, weekday, template_id)
        SELECT gen_random_uuid(), ${tenant}::uuid, ${branchId}::uuid,
          ${actors[key].userId}::uuid, n, ${templateId}::uuid
        FROM generate_series(${from}::int, ${to}::int) n`);
    await weekly('own', A, full, 1, 5);
    await weekly('colleague', A, full, 1, 7);
    // Left over at A from before the move: the user now only has a role at B.
    await weekly('moved', A, full, 1, 1);
    await weekly('moved', B, fullB, 2, 2);
    // Weekly at B on Tuesday, but a leftover exception shift at A that same Tuesday.
    await weekly('crossed', B, fullB, 2, 2);
    // Not an active performer anywhere: weekly rows must not count (as /me/today, booking).
    await weekly('empty', A, full, 1, 7);
    const shift = (key: Key, date: string, from: number, to: number) =>
      tx.execute(sql`INSERT INTO shifts
        (id, tenant_id, branch_id, user_id, work_date, starts_at, ends_at, created_by)
        VALUES (${uuid()}::uuid, ${tenant}::uuid, ${A}::uuid, ${actors[key].userId}::uuid,
          ${date}::date, ${at(date, from)}::timestamptz, ${at(date, to)}::timestamptz,
          ${actors.owner.userId}::uuid)`);
    await shift('own', addDays(MON, 2), 9, 12);
    await shift('colleague', addDays(MON, 1), 13, 17);
    await shift('crossed', addDays(MON, 1), 9, 11);
    const leave = async (key: Key, status: string, hour: number) => {
      const id = uuid();
      const decided = status !== 'pending' && status !== 'cancelled';
      await tx.execute(sql`INSERT INTO time_off_requests
        (id, tenant_id, branch_id, user_id, starts_at, ends_at, status, requested_by,
          decided_by, decided_at, reason, decision_reason)
        VALUES (${id}::uuid, ${tenant}::uuid, ${A}::uuid, ${actors[key].userId}::uuid,
          ${at(addDays(MON, 5), hour)}::timestamptz, ${at(addDays(MON, 5), hour + 1)}::timestamptz,
          ${status}, ${actors[key].userId}::uuid,
          ${decided ? actors.owner.userId : null}::uuid, ${decided ? new Date() : null},
          ${CANARY}, ${status === 'rejected' ? DECISION_CANARY : null})`);
      return id;
    };
    for (const [status, hour] of [
      ['pending', 8],
      ['approved', 10],
      ['rejected', 12],
      ['cancelled', 14],
    ] as const)
      timeOffIds[status] = await leave('own', status, hour);
    colleagueTimeOff = await leave('colleague', 'pending', 9);
    crossedTimeOff = await leave('crossed', 'pending', 9);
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
}, 90_000);

afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /me/schedule', () => {
  it('returns weekly days and the exception day for an own-scope user', async () => {
    const { body } = await read('own');
    expect(body.days).toEqual([
      weeklyDay(MON, A),
      weeklyDay(addDays(MON, 1), A),
      {
        date: addDays(MON, 2),
        branchId: A,
        source: 'exception',
        segments: [{ startsAt: at(addDays(MON, 2), 9), endsAt: at(addDays(MON, 2), 12) }],
      },
      weeklyDay(addDays(MON, 3), A),
      weeklyDay(addDays(MON, 4), A),
    ]);
  });

  it('lists own pending, approved and rejected leave without reasons', async () => {
    const { body, text } = await read('own');
    expect(body.timeOff.map((row) => [row.id, row.status, row.branchId])).toEqual([
      [timeOffIds.pending, 'pending', A],
      [timeOffIds.approved, 'approved', A],
      [timeOffIds.rejected, 'rejected', A],
    ]);
    expect(text).not.toContain(timeOffIds.cancelled);
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain(DECISION_CANARY);
    expect(text).not.toMatch(/reason/i);
  });

  it("never includes a colleague's weekly, shift or leave", async () => {
    const own = await read('own');
    expect(own.text).not.toContain(colleagueTimeOff);
    expect(own.text).not.toContain(actors.colleague.userId);
    expect(own.body.days.some((day) => day.date === addDays(MON, 5))).toBe(false);
    const colleague = await read('colleague');
    expect(colleague.body.days.find((day) => day.date === addDays(MON, 2))).toEqual(
      weeklyDay(addDays(MON, 2), A),
    );
    expect(colleague.body.timeOff.map((row) => row.id)).toEqual([colleagueTimeOff]);
    for (const id of Object.values(timeOffIds)) expect(colleague.text).not.toContain(id);
  });

  it('drops branches where the caller no longer has a role', async () => {
    const { body, text } = await read('moved');
    expect(body).toEqual({ days: [weeklyDay(addDays(MON, 1), B)], timeOff: [] });
    expect(text).not.toContain(A);
  });

  it('lets an exception shift in another branch replace the weekly day everywhere', async () => {
    const { body, text } = await read('crossed');
    // The A shift hides the B weekly Tuesday; the A day itself is dropped (no role at A).
    expect(body.days).toEqual([]);
    // Leave at a branch the caller no longer covers is hidden (scoped like /me/today).
    expect(body.timeOff).toEqual([]);
    expect(text).not.toContain(crossedTimeOff);
  });

  it('returns nothing of tenant A to a foreign-tenant user', async () => {
    const { body, text } = await read('foreign');
    expect(body).toEqual({ days: [], timeOff: [] });
    for (const id of [A, B, tenant, actors.own.userId, ...Object.values(timeOffIds)])
      expect(text).not.toContain(id);
  });

  it('requires shift.view', async () => {
    expect(codeOf(await call('registerOnly', 'GET', schedulePath()))).toBe('403 PERMISSION_DENIED');
  });

  it('denies a just-revoked grant', async () => {
    expect((await call('revoked', 'GET', schedulePath())).status).toBe(200);
    const roleResponse = await call('owner', 'GET', `/roles/${revocableRole}`);
    expect(roleResponse.status, roleResponse.text).toBe(200);
    const revoke = await call('owner', 'PATCH', `/roles/${revocableRole}`, {
      version: json(roleResponse.text).version,
      grants: [],
    });
    expect(revoke.status, revoke.text).toBe(200);
    expect(codeOf(await call('revoked', 'GET', schedulePath()))).toBe('403 PERMISSION_DENIED');
  });

  it.each([
    ['from after to', schedulePath(SUN, MON)],
    ['63-day range', schedulePath(MON, addDays(MON, 62))],
    ['from=abc', `/me/schedule?from=abc&to=${SUN}`],
    ['missing query', '/me/schedule'],
  ])('rejects %s', async (_label, path) => {
    expect(codeOf(await call('own', 'GET', path))).toBe('400 BAD_REQUEST');
  });

  it('returns empty lists when the caller has no shifts, leave or active performer weekly', async () => {
    expect((await read('empty')).body).toEqual({ days: [], timeOff: [] });
  });

  it('keeps one audit row and one outbox event for request and cancel', async () => {
    const date = addDays(today, 40);
    const created = await call('own', 'POST', `/branches/${A}/time-off`, {
      allDay: true,
      fromDate: date,
      toDate: date,
    });
    expect(created.status, created.text).toBe(201);
    const id = json(created.text).id as string;
    const count = (query: ReturnType<typeof sql>) =>
      withTenant(tenant, async (tx) => (await tx.execute(query)).rows.length);
    expect(
      await count(sql`SELECT 1 FROM audit_logs
        WHERE object_id = ${id}::uuid AND action = 'time_off.requested'`),
    ).toBe(1);
    expect(
      await count(sql`SELECT 1 FROM outbox_events WHERE event_type = 'time_off.requested'
        AND payload->>'requestId' = ${id}`),
    ).toBe(1);
    const cancelled = await call('own', 'POST', `/branches/${A}/time-off/${id}/cancel`, {
      version: 1,
    });
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(
      await count(sql`SELECT 1 FROM audit_logs
        WHERE object_id = ${id}::uuid AND action = 'time_off.cancelled'`),
    ).toBe(1);
  });
});
