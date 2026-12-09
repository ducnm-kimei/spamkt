// S4-05d (US-BKG-02; permissions.md §7.2 item 3, §7.3, §8; CLAUDE.md invariants 1, 2, 3, 8):
// /branches/:branchId/booking-settings over real HTTP. booking.settings over the branch (a
// manager of branch A on branch B, another tenant's, malformed ids: the same 404; Sale: 403).
// One version for settings + opening hours + closures; PUT replaces all three; one
// `branch.booking_settings_changed` audit row per change with ids and codes only.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { branchBookingSettingsSchema, type Permission } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  branchPerformers,
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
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

type Key = 'owner' | 'mgrA' | 'saleA' | 'settingsA' | 'ownerT2';
const MARKER = `Bi mat ${uuidv7().slice(-8)}`;
const logs: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let A: string;
let B: string;
let actors: Record<Key, SignedIn>;
const hostOf: Record<string, string> = {};
const HOST = { a: `bs-${uuidv7()}.spa.localhost`, b: `bs-b-${uuidv7()}.spa.localhost` };

const call = (key: Key, method: string, path: string, body?: unknown) =>
  send(server.port, method, `${key === 'ownerT2' ? HOST.b : HOST.a}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const path = (branch: string) => `/branches/${branch}/booking-settings`;
const coveragePath = (branch: string) => `${path(branch)}/shift-coverage`;
const problemOf = (text: string) => {
  const b = json(text);
  delete b.requestId;
  return b;
};
const put = (key: Key, branch: string, body: Record<string, unknown>) =>
  call(key, 'PUT', path(branch), body);
const payload = (extra: Record<string, unknown> = {}) => ({
  version: 0,
  minLeadMinutes: 30,
  maxAdvanceDays: 30,
  slotStepMinutes: 30,
  openingHours: [
    { weekday: 1, opensAt: '08:00', closesAt: '12:00' },
    { weekday: 1, opensAt: '13:00', closesAt: '18:00' },
    { weekday: 6, opensAt: '09:00', closesAt: '15:00' },
  ],
  closures: [{ date: '2027-01-01', reason: `Tet ${MARKER}` }],
  ...extra,
});
const read = async (key: Key, branch: string) => {
  const reply = await call(key, 'GET', path(branch));
  expect(reply.status, reply.text).toBe(200);
  return branchBookingSettingsSchema.parse(json(reply.text));
};
const audits = (tenantId: string, branchId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ after: Record<string, unknown> }>(
      sql`SELECT after FROM audit_logs WHERE action = 'branch.booking_settings_changed'
        AND object_id = ${branchId}::uuid ORDER BY created_at, id`,
    );
    return rows;
  });
const newBranch = async () => {
  const id = uuidv7();
  await withTenant(ta, (tx) =>
    tx.insert(branches).values({ id, tenantId: ta, name: `S ${id.slice(-8)}` }),
  );
  return id;
};
const newPerformer = (
  branchId: string,
  status: 'active' | 'inactive' = 'active',
  disabled = false,
  withRole = true,
) =>
  withTenant(ta, async (tx) => {
    const userId = uuidv7();
    await lockRbacRevision(tx);
    await tx.insert(users).values({
      id: userId,
      tenantId: ta,
      fullName: 'Coverage performer',
      email: `${userId}@test.vn`,
      status: disabled ? 'disabled' : 'active',
      disabledAt: disabled ? new Date() : null,
    });
    await tx.insert(branchPerformers).values({ tenantId: ta, branchId, userId, status });
    if (withRole) {
      const ids = await seedSystemRoles(tx, ta);
      await tx.insert(userBranchRoles).values({
        tenantId: ta,
        userId,
        roleId: ids.technician,
        branchId,
      });
    }
    return userId;
  });

const coverageDates = () =>
  withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{ date: string }>(
      sql`SELECT to_char((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + n, 'YYYY-MM-DD') AS date
        FROM generate_series(-1, 14) AS days(n) ORDER BY n`,
    );
    return rows.map(({ date }) => date);
  });
const seedShift = (branchId: string, userId: string, date: string, hour = 1) =>
  withTenant(ta, (tx) =>
    tx.execute(sql`INSERT INTO shifts (id, tenant_id, branch_id, user_id, work_date, starts_at,
      ends_at, created_by) VALUES (${uuidv7()}, ${ta}, ${branchId}, ${userId}, ${date}::date,
      ((${date}::date + make_time(${hour}::int, 0, 0)) AT TIME ZONE 'Asia/Ho_Chi_Minh'),
      ((${date}::date + make_time(${hour}::int, 30, 0)) AT TIME ZONE 'Asia/Ho_Chi_Minh'),
      ${actors.owner.userId})`),
  );
const configureCoverage = async (
  branchId: string,
  lastOpenWeekday = 7,
  closures: string[] = [],
) => {
  const reply = await put(
    'owner',
    branchId,
    payload({
      useShifts: true,
      openingHours: Array.from({ length: lastOpenWeekday }, (_, index) => ({
        weekday: index + 1,
        opensAt: '08:00',
        closesAt: '20:00',
      })),
      closures: closures.map((date) => ({ date, reason: null })),
    }),
  );
  expect(reply.status, reply.text).toBe(200);
};
const seedWeeklyTemplate = (branchId: string) =>
  withTenant(ta, async (tx) => {
    const id = uuidv7();
    await tx.execute(sql`INSERT INTO shift_templates (id, tenant_id, branch_id, name)
      VALUES (${id}, ${ta}, ${branchId}, 'Weekly full day')`);
    await tx.execute(sql`INSERT INTO shift_template_segments
      (id, tenant_id, template_id, branch_id, position, starts_local, ends_local)
      VALUES (${uuidv7()}, ${ta}, ${id}, ${branchId}, 1, '08:00', '20:00')`);
    return id;
  });
const seedWeekly = (
  branchId: string,
  userId: string,
  templateId: string | null,
  lastWorkingWeekday = 6,
) =>
  withTenant(ta, (tx) =>
    tx.execute(sql`INSERT INTO staff_weekly_schedules
      (id, tenant_id, branch_id, user_id, weekday, template_id)
      SELECT gen_random_uuid(), ${ta}, ${branchId}, ${userId}, n,
        CASE WHEN n <= ${lastWorkingWeekday} THEN ${templateId}::uuid END
      FROM generate_series(1, 7) AS days(n)`),
  );
const weeklyCoverageFixture = async () => {
  const branchId = await newBranch();
  await configureCoverage(branchId, 6);
  const templateId = await seedWeeklyTemplate(branchId);
  for (let i = 0; i < 2; i += 1)
    await seedWeekly(branchId, await newPerformer(branchId), templateId);
  return { branchId, days: (await coverageDates()).slice(1, -1) };
};

beforeAll(async () => {
  [ta, tb] = [await createTestTenant(), await createTestTenant()];
  Object.assign(hostOf, { [HOST.a]: ta, [HOST.b]: tb });
  const keys: Key[] = ['owner', 'mgrA', 'saleA', 'settingsA', 'ownerT2'];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys)
    entries.push([key, await signedIn(key === 'ownerT2' ? tb : ta, `Staff ${key}`)]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B] = [uuidv7(), uuidv7()];
  await withTenant(ta, (tx) =>
    tx.insert(branches).values([
      { id: A, tenantId: ta, name: 'Branch A' },
      { id: B, tenantId: ta, name: 'Branch B' },
    ]),
  );
  const roleId = uuidv7();
  await withTenant(ta, async (tx) => {
    await tx.insert(roles).values({ id: roleId, tenantId: ta, name: `Vai ${roleId}` });
    await tx.insert(rolePermissions).values({
      tenantId: ta,
      roleId,
      permissionKey: 'booking.settings' satisfies Permission,
      scope: 'branch',
    });
    const ids = await seedSystemRoles(tx, ta);
    const plan: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrA', ids.manager, A],
      ['saleA', ids.sale, A],
      ['settingsA', roleId, A],
    ];
    for (const [key, role, branchId] of plan)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: ta, userId: actors[key].userId, roleId: role, branchId });
  });
  await withTenant(tb, async (tx) => {
    const ids = await seedSystemRoles(tx, tb);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tb, userId: actors.ownerT2.userId, roleId: ids.owner, branchId: null });
  });
  const app = await createApp(
    config,
    createLogger('debug', { write: (line: string) => void logs.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hostOf[(req.headers.host ?? '').split(':')[0]!] ?? ta,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('/branches/:branchId/booking-settings', () => {
  it('four cases: allowed, 403 without the permission, 404 outside the scope, 404 other tenant', async () => {
    for (const key of ['owner', 'mgrA', 'settingsA'] as const)
      expect(await read(key, A), key).toMatchObject({ branchId: A });
    expect((await put('mgrA', A, payload())).status).toBe(200);
    expect((await put('settingsA', A, payload({ version: 1 }))).status).toBe(200);
    expect((await put('owner', B, payload())).status).toBe(200);
    expect(codeOf(await call('saleA', 'GET', path(A)))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await put('saleA', A, payload({ version: 2 })))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await call('mgrA', 'GET', path(B)),
      await put('mgrA', B, payload({ version: 1 })),
      await call('settingsA', 'GET', path(B)),
      await put('settingsA', B, payload({ version: 1 })),
      await call('ownerT2', 'GET', path(A)),
      await put('ownerT2', A, payload({ version: 2 })),
      await call('owner', 'GET', path('not-a-uuid')),
      await call('owner', 'GET', path(uuidv7())),
      await put('owner', uuidv7(), payload()),
    ];
    for (const reply of misses) expect(codeOf(reply), reply.text).toBe('404 NOT_FOUND');
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(problemOf(misses[0]!.text));
    // Nothing leaked or written by the refused calls.
    expect((await read('owner', B)).version).toBe(1);
  });

  it('first GET returns the defaults with version 0; no autoApprove', async () => {
    const bid = await newBranch();
    const reply = await call('owner', 'GET', path(bid));
    expect(json(reply.text)).toEqual({
      branchId: bid,
      version: 0,
      minLeadMinutes: 60,
      maxAdvanceDays: 14,
      slotStepMinutes: 15,
      useShifts: false,
      openingHours: [],
      closures: [],
    });
    expect(reply.headers['cache-control']).toBe('no-store');
  });

  it('PUT version 0 creates (version 1); a second PUT version 0 is 409; the right version bumps', async () => {
    const bid = await newBranch();
    const first = await put('owner', bid, payload());
    expect(first.status, first.text).toBe(200);
    const saved = branchBookingSettingsSchema.parse(json(first.text));
    expect(saved).toMatchObject({ version: 1, minLeadMinutes: 30, slotStepMinutes: 30 });
    expect(saved.openingHours).toHaveLength(3);
    expect(saved.closures).toEqual([{ date: '2027-01-01', reason: `Tet ${MARKER}` }]);
    expect(codeOf(await put('owner', bid, payload()))).toBe('409 VERSION_CONFLICT');
    const next = await put(
      'owner',
      bid,
      payload({
        version: 1,
        openingHours: [{ weekday: 3, opensAt: '07:30', closesAt: '11:00' }],
        closures: [
          { date: '2027-01-01', reason: null },
          { date: '2027-02-10', reason: 'Nghi' },
        ],
      }),
    );
    expect(next.status, next.text).toBe(200);
    const got = await read('owner', bid);
    expect(got.version).toBe(2);
    expect(got.openingHours).toEqual([{ weekday: 3, opensAt: '07:30', closesAt: '11:00' }]);
    expect(got.closures).toEqual([
      { date: '2027-01-01', reason: null },
      { date: '2027-02-10', reason: 'Nghi' },
    ]);
    expect(codeOf(await put('owner', bid, payload({ version: 1 })))).toBe('409 VERSION_CONFLICT');
    expect((await read('owner', bid)).version).toBe(2);
  });

  it('two concurrent PUTs with version 0: exactly one 200 and one 409', async () => {
    const fresh = await newBranch();
    const first = await Promise.all([
      put('owner', fresh, payload({ minLeadMinutes: 10 })),
      put('owner', fresh, payload({ minLeadMinutes: 20 })),
    ]);
    expect(first.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await read('owner', fresh)).version).toBe(1);
  });

  it('enables shifts on the first save and audits the change from the default', async () => {
    const bid = await newBranch();
    const reply = await put('owner', bid, payload({ useShifts: true }));
    expect(reply.status, reply.text).toBe(200);
    expect(await read('owner', bid)).toMatchObject({ version: 1, useShifts: true });
    const rows = await audits(ta, bid);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.after.fieldCodes).toContain('use_shifts');
  });

  it('toggles shifts with versioning, preserves the setting for legacy PUTs and leaves appointments intact', async () => {
    const bid = await newBranch();
    const performer = await newPerformer(bid);
    const service = uuidv7();
    const customer = uuidv7();
    const appointment = uuidv7();
    await withTenant(ta, async (tx) => {
      await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
        VALUES (${service}, ${ta}, 'Coverage treatment', 30)`);
      await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
        VALUES (${ta}, ${bid}, ${service})`);
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
        VALUES (${customer}, ${ta}, ${bid}, 'manual')`);
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id,
        service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
        VALUES (${appointment}, ${ta}, ${customer}, ${bid}, ${service}, ${performer},
        now() + interval '1 day', now() + interval '1 day 30 minutes',
        now() + interval '1 day 30 minutes', 'confirmed', 'staff', ${actors.owner.userId})`);
    });
    const appointments = () =>
      withTenant(
        ta,
        async (tx) =>
          (await tx.execute(sql`SELECT * FROM appointments WHERE branch_id = ${bid}::uuid`)).rows,
      );
    const before = await appointments();
    expect(before).toMatchObject([{ id: appointment, status: 'confirmed' }]);
    expect((await put('owner', bid, payload())).status).toBe(200);
    expect(await read('owner', bid)).toMatchObject({ version: 1, useShifts: false });
    const enabled = await put('owner', bid, payload({ version: 1, useShifts: true }));
    expect(enabled.status, enabled.text).toBe(200);
    expect(await read('owner', bid)).toMatchObject({ version: 2, useShifts: true });
    expect(await appointments()).toEqual(before);
    const afterEnable = await audits(ta, bid);
    expect(afterEnable).toHaveLength(2);
    expect(afterEnable[1]!.after.fieldCodes).toEqual(['use_shifts']);

    for (const same of [payload({ version: 2 }), payload({ version: 2, useShifts: true })]) {
      const reply = await put('owner', bid, same);
      expect(reply.status, reply.text).toBe(200);
      expect(json(reply.text)).toMatchObject({ version: 2, useShifts: true });
    }
    expect(await audits(ta, bid)).toEqual(afterEnable);

    const disabled = await put('owner', bid, payload({ version: 2, useShifts: false }));
    expect(disabled.status, disabled.text).toBe(200);
    expect(await read('owner', bid)).toMatchObject({ version: 3, useShifts: false });
    expect(await appointments()).toEqual(before);
  });

  it('rejects bad bodies with 400 and leaves nothing behind', async () => {
    const bid = await newBranch();
    const bad: Record<string, unknown>[] = [
      payload({
        openingHours: [
          { weekday: 2, opensAt: '08:00', closesAt: '09:00' },
          { weekday: 2, opensAt: '10:00', closesAt: '11:00' },
          { weekday: 2, opensAt: '12:00', closesAt: '13:00' },
        ],
      }),
      payload({
        openingHours: [
          { weekday: 2, opensAt: '08:00', closesAt: '10:00' },
          { weekday: 2, opensAt: '09:00', closesAt: '11:00' },
        ],
      }),
      payload({ autoApprove: true }),
      payload({
        closures: [
          { date: '2027-03-03', reason: null },
          { date: '2027-03-03', reason: 'x' },
        ],
      }),
      payload({ minLeadMinutes: 2 * 1440, maxAdvanceDays: 2 }),
      payload({ slotStepMinutes: 7 }),
      payload({ openingHours: [{ weekday: 1, opensAt: '12:00', closesAt: '08:00' }] }),
      { ...payload(), version: undefined },
    ];
    for (const body of bad) expect((await put('owner', bid, body)).status).toBe(400);
    expect((await read('owner', bid)).version).toBe(0);
    expect(await audits(ta, bid)).toHaveLength(0);
  });

  it('audits one row per change with group codes and counts, never a reason or date', async () => {
    const bid = await newBranch();
    await put('owner', bid, payload());
    // Unchanged replacement: 200, version kept, no audit row.
    const same = await put('owner', bid, payload({ version: 1 }));
    expect(branchBookingSettingsSchema.parse(json(same.text)).version).toBe(1);
    await put('owner', bid, payload({ version: 1, minLeadMinutes: 45, closures: [] }));
    await put('owner', bid, payload({ version: 99 })); // 409: no row
    const rows = await audits(ta, bid);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.after).toEqual({
      fieldCodes: [
        'min_lead_minutes',
        'max_advance_days',
        'slot_step_minutes',
        'opening_hours',
        'closures',
      ],
      closuresAdded: 1,
      closuresRemoved: 0,
    });
    expect(rows[1]!.after).toEqual({
      fieldCodes: ['min_lead_minutes', 'closures'],
      closuresAdded: 0,
      closuresRemoved: 1,
    });
    expect(JSON.stringify(rows)).not.toContain(MARKER);
    expect(JSON.stringify(rows)).not.toContain('2027-01-01');
    expect(logs.join('\n')).not.toContain(MARKER);
  });
});

describe('GET /branches/:branchId/booking-settings/shift-coverage', () => {
  it('requires booking.settings in scope and sees a revocation on the same session', async () => {
    const allowed = await call('settingsA', 'GET', coveragePath(A));
    expect(allowed.status, allowed.text).toBe(200);
    expect(allowed.headers['cache-control']).toBe('no-store');
    expect(codeOf(await call('saleA', 'GET', coveragePath(A)))).toBe('403 PERMISSION_DENIED');
    const misses = await Promise.all([
      call('settingsA', 'GET', coveragePath(B)),
      call('ownerT2', 'GET', coveragePath(A)),
    ]);
    for (const miss of misses) expect(codeOf(miss)).toBe('404 NOT_FOUND');
    expect(problemOf(misses[0]!.text)).toEqual(problemOf(misses[1]!.text));
    const assignments = await withTenant(ta, async (tx) => {
      await lockRbacRevision(tx);
      return (
        await tx.execute<{ role_id: string }>(sql`DELETE FROM user_branch_roles
          WHERE user_id = ${actors.settingsA.userId}::uuid AND branch_id = ${A}::uuid
          RETURNING role_id`)
      ).rows;
    });
    expect(assignments).toHaveLength(1);
    try {
      expect(codeOf(await call('settingsA', 'GET', coveragePath(A)))).toBe('403 PERMISSION_DENIED');
    } finally {
      await withTenant(ta, async (tx) => {
        await lockRbacRevision(tx);
        await tx.insert(userBranchRoles).values({
          tenantId: ta,
          userId: actors.settingsA.userId,
          roleId: assignments[0]!.role_id,
          branchId: A,
        });
      });
    }
  });

  it('counts each active performer once per local date and ignores shifts outside the 14-day window', async () => {
    const bid = await newBranch();
    await configureCoverage(bid);
    const scheduled = await newPerformer(bid);
    const unscheduled = await newPerformer(bid);
    const dates = await coverageDates();
    const days = dates.slice(1, -1);
    await seedShift(bid, scheduled, days[0]!);
    await seedShift(bid, scheduled, days[0]!, 2);
    await seedShift(bid, scheduled, days[3]!);
    await seedShift(bid, unscheduled, dates[0]!);
    await seedShift(bid, unscheduled, dates[15]!);

    const reply = await call('owner', 'GET', coveragePath(bid));
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual({
      windowDays: 14,
      from: days[0],
      activePerformers: 2,
      performersWithoutShift: 1,
      uncoveredDays: days.map((date, i) => ({ date, missing: i === 0 || i === 3 ? 1 : 2 })),
    });
  });

  it('counts weekly schedules as coverage and skips closed days', async () => {
    const { branchId, days } = await weeklyCoverageFixture();
    const reply = await call('owner', 'GET', coveragePath(branchId));
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual({
      windowDays: 14,
      from: days[0],
      activePerformers: 2,
      performersWithoutShift: 0,
      uncoveredDays: [],
    });
  });

  it('counts weekly schedules toward performer coverage without opening hours', async () => {
    const bid = await newBranch();
    await configureCoverage(bid, 0);
    const templateId = await seedWeeklyTemplate(bid);
    for (let i = 0; i < 2; i += 1) await seedWeekly(bid, await newPerformer(bid), templateId);
    const [, today] = await coverageDates();
    const reply = await call('owner', 'GET', coveragePath(bid));
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual({
      windowDays: 14,
      from: today,
      activePerformers: 2,
      performersWithoutShift: 0,
      uncoveredDays: [],
    });
  });

  it('still reports a performer whose weekly schedule is empty', async () => {
    const { branchId, days } = await weeklyCoverageFixture();
    await seedWeekly(branchId, await newPerformer(branchId), null);
    const reply = await call('owner', 'GET', coveragePath(branchId));
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual({
      windowDays: 14,
      from: days[0],
      activePerformers: 3,
      performersWithoutShift: 1,
      uncoveredDays: days
        .filter((date) => new Date(date).getUTCDay() !== 0)
        .map((date) => ({ date, missing: 1 })),
    });
  });

  it('treats an exception at another branch as replacing the weekly day', async () => {
    const bid = await newBranch();
    const other = await newBranch();
    await configureCoverage(bid);
    const userId = await newPerformer(bid);
    await seedWeekly(bid, userId, await seedWeeklyTemplate(bid), 7);
    await withTenant(ta, (tx) =>
      tx.insert(branchPerformers).values({ tenantId: ta, branchId: other, userId }),
    );
    const days = (await coverageDates()).slice(1, -1);
    await seedShift(other, userId, days[0]!);
    const reply = await call('owner', 'GET', coveragePath(bid));
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual({
      windowDays: 14,
      from: days[0],
      activePerformers: 1,
      performersWithoutShift: 0,
      uncoveredDays: [{ date: days[0], missing: 1 }],
    });
  });

  it('ignores closures in uncoveredDays', async () => {
    const bid = await newBranch();
    const days = (await coverageDates()).slice(1, -1);
    const closed = days[3]!;
    await configureCoverage(bid, 7, [closed]);
    await newPerformer(bid);
    const reply = await call('owner', 'GET', coveragePath(bid));
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual({
      windowDays: 14,
      from: days[0],
      activePerformers: 1,
      performersWithoutShift: 1,
      uncoveredDays: days.filter((date) => date !== closed).map((date) => ({ date, missing: 1 })),
    });
  });

  it('counts shifts on closed days toward performer coverage without uncovering those days', async () => {
    const bid = await newBranch();
    const days = (await coverageDates()).slice(1, -1);
    const closed = days.find((date) => new Date(date).getUTCDay() !== 0)!;
    const sunday = days.find((date) => new Date(date).getUTCDay() === 0)!;
    await configureCoverage(bid, 6, [closed]);
    const userId = await newPerformer(bid);
    await seedShift(bid, userId, closed);
    await seedShift(bid, userId, sunday);
    const reply = await call('owner', 'GET', coveragePath(bid));
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual({
      windowDays: 14,
      from: days[0],
      activePerformers: 1,
      performersWithoutShift: 0,
      uncoveredDays: days
        .filter((date) => date !== closed && new Date(date).getUTCDay() !== 0)
        .map((date) => ({ date, missing: 1 })),
    });
  });

  it('returns no uncovered days when the branch has no active performers with active accounts', async () => {
    const bid = await newBranch();
    const [, today] = await coverageDates();
    const expected = {
      windowDays: 14,
      from: today,
      activePerformers: 0,
      performersWithoutShift: 0,
      uncoveredDays: [],
    };
    const readCoverage = async () => {
      const reply = await call('owner', 'GET', coveragePath(bid));
      expect(reply.status, reply.text).toBe(200);
      expect(json(reply.text)).toEqual(expected);
    };
    await readCoverage();
    await newPerformer(bid, 'inactive');
    await newPerformer(bid, 'active', true);
    await readCoverage();
  });

  it('does not count an active performer without a role at the branch', async () => {
    const bid = await newBranch();
    await newPerformer(bid, 'active', false, false);
    const [, today] = await coverageDates();
    const reply = await call('owner', 'GET', coveragePath(bid));
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual({
      windowDays: 14,
      from: today,
      activePerformers: 0,
      performersWithoutShift: 0,
      uncoveredDays: [],
    });
  });

  it('does not count a shift at another branch of the tenant toward coverage', async () => {
    const bid = await newBranch();
    await configureCoverage(bid);
    const other = await newBranch();
    const userId = await newPerformer(bid);
    await withTenant(ta, (tx) =>
      tx.insert(branchPerformers).values({ tenantId: ta, branchId: other, userId }),
    );
    const days = (await coverageDates()).slice(1, -1);
    await seedShift(other, userId, days[0]!);
    const reply = await call('owner', 'GET', coveragePath(bid));
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual({
      windowDays: 14,
      from: days[0],
      activePerformers: 1,
      performersWithoutShift: 1,
      uncoveredDays: days.map((date) => ({ date, missing: 1 })),
    });
  });
});
