// S5-11a; invariants 1, 2, 7: real HTTP, scopes, RLS and numbers of the appointment report.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  APPOINTMENT_STATUSES,
  appointmentReportSchema,
  localDateTimeToUtcMs,
  summarizeStaffActivity,
  type AppointmentReport,
  type AppointmentStatus,
} from '@spamkt/shared';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { countStatements } from '../support/count-statements.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import {
  bindHost,
  call,
  codeOf,
  signedIn,
  startServer,
  type Server,
} from '../support/session-http.js';

let server: Server;
beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

const DAY = '2026-01-02';
const ZONE = 'Asia/Ho_Chi_Minh';
const NOON = '2026-01-02T03:00:00Z'; // 10:00 Vietnam
const MARKERS = ['PRIVATE-CUSTOMER-MARKER', 'PRIVATE-NOTE-MARKER', 'PRIVATE-INTERNAL-MARKER'];
const zeros = () =>
  Object.fromEntries(APPOINTMENT_STATUSES.map((s) => [s, 0])) as Record<AppointmentStatus, number>;
const by = (patch: Partial<Record<AppointmentStatus, number>>) => ({ ...zeros(), ...patch });

async function fixture() {
  const tenantId = await createTestTenant(`Appt report ${uuidv7()}`);
  const host = `appt-report-${uuidv7()}.spa.localhost`;
  bindHost(host, tenantId);
  const [owner, manager, p1, p2, denied] = await Promise.all(
    ['Owner', 'Manager', 'Performer One', 'Performer Two', 'Custom'].map((n) =>
      signedIn(tenantId, n),
    ),
  );
  const [a, b, service] = [uuidv7(), uuidv7(), uuidv7()];
  const customers = [uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    const roles = await seedSystemRoles(tx, tenantId);
    await tx.execute(sql`INSERT INTO branches(id,tenant_id,name)
      VALUES (${a},${tenantId},'Branch A'),(${b},${tenantId},'Branch B')`);
    const noReports = uuidv7();
    await tx.execute(
      sql`INSERT INTO roles(id,tenant_id,name) VALUES (${noReports},${tenantId},'No reports')`,
    );
    for (const [who, role, branch] of [
      [owner!, roles.owner, null],
      [manager!, roles.manager, a],
      [p1!, roles.sale, a],
      [p2!, roles.sale, b],
      [denied!, noReports, null],
    ] as const) {
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuidv7()},${tenantId},${who.userId},${role},${branch})`);
    }
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes)
      VALUES (${service},${tenantId},'Treatment',30)`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${tenantId},${a},${service}),(${tenantId},${b},${service})`);
    for (const [branch, who] of [
      [a, p1!],
      [b, p2!],
    ] as const) {
      await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
        VALUES (${tenantId},${branch},${who.userId})`);
      await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
        VALUES (${tenantId},${branch},${who.userId},${service})`);
    }
    // The manager also works shifts at branch A (shifts need a branch performer row).
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${tenantId},${a},${manager!.userId})`);
    for (const [i, id] of customers.entries()) {
      await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
        VALUES (${id},${tenantId},'manual',${`${MARKERS[0]} ${i}`})`);
    }
  });
  let seq = 0;
  const appointment = (
    branch: string,
    performer: string | null,
    status: AppointmentStatus,
    customer: string,
    startsAt = new Date(Date.parse(NOON) + ++seq * 3_600_000).toISOString(),
    minutes = 30,
    history = false,
  ) =>
    withTenant(tenantId, async (tx) => {
      const id = uuidv7();
      await tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,
        performer_user_id,status,source,created_by,starts_at,ends_at,blocked_until,customer_note,internal_note)
        VALUES (${id},${tenantId},${customer},${branch},${service},${performer},${status},'staff',
        ${owner!.userId},${startsAt}::timestamptz,${startsAt}::timestamptz + make_interval(mins => ${minutes}),
        ${startsAt}::timestamptz + make_interval(mins => ${minutes}),${MARKERS[1]},${MARKERS[2]})`);
      if (history)
        for (const to of ['checked_in', 'completed'])
          await tx.execute(sql`INSERT INTO appointment_status_history
            (id,tenant_id,appointment_id,to_status,actor_kind,actor_user_id)
            VALUES (${uuidv7()},${tenantId},${id},${to},'user',${owner!.userId})`);
    });
  const shift = (branch: string, who: string, fromHour: number, minutes: number, day = DAY) =>
    withTenant(tenantId, (tx) => {
      const start = localDateTimeToUtcMs(day, fromHour * 60, ZONE);
      return tx.execute(sql`INSERT INTO shifts(id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
        VALUES (${uuidv7()},${tenantId},${branch},${who},${day}::date,${new Date(start)},
        ${new Date(start + minutes * 60_000)},${owner!.userId},1)`);
    });
  const [c1, c2, c3] = customers as [string, string, string];
  // Branch A, performer one: 3 completed (two customers), 1 no-show, 1 confirmed.
  await appointment(a, p1!.userId, 'completed', c1, undefined, 30, true);
  await appointment(a, p1!.userId, 'completed', c2);
  await appointment(a, p1!.userId, 'completed', c2);
  await appointment(a, p1!.userId, 'no_show', c3);
  await appointment(a, p1!.userId, 'confirmed', c3);
  // Vietnam day boundary: 23:59 belongs to DAY, 00:00 to the next day.
  await appointment(a, p1!.userId, 'confirmed', c3, '2026-01-02T16:59:00Z', 1);
  await appointment(a, p1!.userId, 'confirmed', c3, '2026-01-02T17:00:00Z');
  // Branch B, performer two; and one unassigned appointment at branch A.
  await appointment(b, p2!.userId, 'completed', c3);
  await appointment(b, p2!.userId, 'cancelled', c3);
  await appointment(a, null, 'rejected', c3); // only rejected/cancelled may lack a performer
  await shift(a, p1!.userId, 9, 480);
  await shift(b, p2!.userId, 8, 240);
  await shift(a, manager!.userId, 18, 60);
  const get = (token = owner!.token, query = `from=${DAY}&to=${DAY}`) =>
    call(server, 'GET', host, `/reports/appointments?${query}`, token);
  const parsed = async (token?: string, query?: string): Promise<AppointmentReport> => {
    const reply = await get(token, query);
    expect(reply.status, reply.text).toBe(200);
    return appointmentReportSchema.parse(JSON.parse(reply.text));
  };
  return {
    tenantId,
    host,
    a,
    b,
    service,
    c3,
    appointment,
    shift,
    owner: owner!,
    manager: manager!,
    p1: p1!,
    p2: p2!,
    denied: denied!,
    get,
    parsed,
  };
}

const emptyMetrics = {
  byStatus: zeros(),
  customerCount: 0,
  workedMinutes: 0,
  scheduledMinutes: 0,
  noShowRate: null,
};

describe('appointment report HTTP', () => {
  it('owner sees all branches and people; numbers match; no private data; tenants are apart', async () => {
    const f = await fixture();
    await fixture(); // Another tenant with identical data must never change the numbers.
    const reply = await f.get();
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    for (const marker of MARKERS) expect(reply.text).not.toContain(marker);
    const report = appointmentReportSchema.parse(JSON.parse(reply.text));
    expect(report.totals).toEqual({
      byStatus: by({ completed: 4, no_show: 1, confirmed: 2, cancelled: 1, rejected: 1 }),
      customerCount: 3,
      workedMinutes: 0,
      scheduledMinutes: 780,
      noShowRate: 1 / 5,
      unassignedCount: 1,
    });
    expect(
      report.byBranch.map((r) => [r.branchName, r.byStatus.completed, r.scheduledMinutes]),
    ).toEqual([
      ['Branch A', 3, 540],
      ['Branch B', 1, 240],
    ]);
    const one = report.byPerformer.find((r) => r.userId === f.p1.userId)!;
    expect(one).toMatchObject({
      name: 'Performer One',
      byStatus: by({ completed: 3, no_show: 1, confirmed: 2 }),
      customerCount: 2,
      scheduledMinutes: 480,
      noShowRate: 0.25,
    });
    // A person with only a shift still has a row.
    expect(report.byPerformer.find((r) => r.userId === f.manager.userId)).toMatchObject({
      byStatus: zeros(),
      scheduledMinutes: 60,
      noShowRate: null,
    });
    expect(report.byPerformer.map((r) => r.userId)).toEqual(
      [f.p1.userId, f.p2.userId, f.manager.userId].sort(),
    );
  });

  it('manager of branch A: only branch A; branch B filter is empty', async () => {
    const f = await fixture();
    const report = await f.parsed(f.manager.token);
    expect(report.byBranch.map((r) => r.branchName)).toEqual(['Branch A']);
    expect(report.totals).toMatchObject({
      byStatus: by({ completed: 3, no_show: 1, confirmed: 2, rejected: 1 }),
      scheduledMinutes: 540,
      unassignedCount: 1,
    });
    expect(report.byPerformer.some((r) => r.userId === f.p2.userId)).toBe(false);
    const outside = await f.parsed(f.manager.token, `from=${DAY}&to=${DAY}&branchIds=${f.b}`);
    expect(outside).toMatchObject({
      totals: { ...emptyMetrics, unassignedCount: 0 },
      byBranch: [],
      byPerformer: [],
    });
  });

  it('own scope: only own appointments and shifts; another performer filter is empty', async () => {
    const f = await fixture();
    const report = await f.parsed(f.p1.token);
    expect(report.byPerformer).toHaveLength(1);
    expect(report.byPerformer[0]).toMatchObject({ userId: f.p1.userId, scheduledMinutes: 480 });
    expect(report.totals).toMatchObject({
      byStatus: by({ completed: 3, no_show: 1, confirmed: 2 }),
      scheduledMinutes: 480,
      unassignedCount: 0,
    });
    const other = await f.parsed(
      f.p1.token,
      `from=${DAY}&to=${DAY}&performerUserId=${f.p2.userId}`,
    );
    expect(other).toMatchObject({
      totals: { ...emptyMetrics, unassignedCount: 0 },
      byBranch: [],
      byPerformer: [],
    });
  });

  it('403 without report.view and right after the permission is revoked; 404-style empty for foreign ids', async () => {
    const f = await fixture();
    expect(codeOf(await f.get(f.denied.token))).toBe('403 PERMISSION_DENIED');
    expect((await f.get(f.manager.token)).status).toBe(200);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions WHERE permission_key='report.view'
        AND role_id IN (SELECT role_id FROM user_branch_roles WHERE user_id=${f.manager.userId})`),
    );
    expect(codeOf(await f.get(f.manager.token))).toBe('403 PERMISSION_DENIED');
    const g = await fixture();
    const foreign = await g.parsed(g.owner.token, `from=${DAY}&to=${DAY}&branchIds=${f.a}`);
    expect(foreign).toMatchObject({ byBranch: [], byPerformer: [] });
    expect(foreign.totals.byStatus).toEqual(zeros());
  });

  it('an empty range is zeros; bad queries are 400', async () => {
    const f = await fixture();
    const report = await f.parsed(f.owner.token, 'from=2025-03-01&to=2025-03-02');
    expect(report).toMatchObject({
      totals: { ...emptyMetrics, unassignedCount: 0 },
      byBranch: [],
      byPerformer: [],
    });
    for (const query of [
      'from=2026-01-03&to=2026-01-02',
      'from=2026-01-01&to=2026-04-03',
      'foo=1',
      'performerUserId=nope',
      'from=1999-01-01',
      'to=9999-12-31',
    ]) {
      expect(codeOf(await f.get(f.owner.token, query))).toBe('400 BAD_REQUEST');
    }
    expect((await f.get(f.owner.token, '')).status).toBe(200);
  });

  it('assigns 23:59 and 00:00 Vietnam time to the right days', async () => {
    const f = await fixture();
    const next = await f.parsed(f.owner.token, 'from=2026-01-03&to=2026-01-03');
    expect(next.totals.byStatus).toEqual(by({ confirmed: 1 }));
    const day = await f.parsed();
    expect(day.totals.byStatus.confirmed).toBe(2);
  });

  it('no-show rate and completed without check-in', async () => {
    const f = await fixture();
    const day = '2026-02-10';
    const at = (h: number) => new Date(localDateTimeToUtcMs(day, h * 60, ZONE)).toISOString();
    for (let i = 0; i < 3; i++) await f.appointment(f.a, f.p1.userId, 'completed', f.c3, at(8 + i));
    await f.appointment(f.a, f.p1.userId, 'no_show', f.c3, at(12));
    const report = await f.parsed(f.owner.token, `from=${day}&to=${day}`);
    expect(report.totals).toMatchObject({ noShowRate: 0.25, customerCount: 1, workedMinutes: 0 });
  });

  it('counts a merged customer once with the customer it was merged into', async () => {
    const f = await fixture();
    const day = '2026-02-11';
    const at = (h: number) => new Date(localDateTimeToUtcMs(day, h * 60, ZONE)).toISOString();
    const [target, source] = [uuidv7(), uuidv7()];
    await withTenant(f.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
        VALUES (${target},${f.tenantId},'manual','Merge target')`);
      await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name,merged_into_id,merged_at)
        VALUES (${source},${f.tenantId},'manual','Merge source',${target},now())`);
    });
    await f.appointment(f.a, f.p1.userId, 'completed', source, at(9));
    await f.appointment(f.a, f.p1.userId, 'completed', target, at(10));
    const report = await f.parsed(f.owner.token, `from=${day}&to=${day}`);
    expect(report.totals.customerCount).toBe(1);
    expect(report.byBranch.map((r) => r.customerCount)).toEqual([1]);
    expect(report.byPerformer.map((r) => r.customerCount)).toEqual([1]);
  });

  it('matches summarizeStaffActivity on the same data', async () => {
    const f = await fixture();
    const report = await f.parsed();
    const [start, end] = [
      localDateTimeToUtcMs(DAY, 0, ZONE),
      localDateTimeToUtcMs('2026-01-03', 0, ZONE),
    ];
    const { appointments, shifts } = await withTenant(f.tenantId, async (tx) => {
      const appts = await tx.execute<{
        id: string;
        status: AppointmentStatus;
        performer_user_id: string | null;
        customer_id: string;
        ci: Date | null;
        co: Date | null;
      }>(sql`SELECT a.id, a.status, a.performer_user_id, a.customer_id,
          (SELECT max(created_at) FROM appointment_status_history WHERE appointment_id = a.id AND to_status='checked_in') AS ci,
          (SELECT max(created_at) FROM appointment_status_history WHERE appointment_id = a.id AND to_status='completed') AS co
        FROM appointments a WHERE a.starts_at >= ${new Date(start)} AND a.starts_at < ${new Date(end)}`);
      const sh = await tx.execute<{ user_id: string; s: Date; e: Date }>(
        sql`SELECT user_id, starts_at AS s, ends_at AS e FROM shifts WHERE work_date = ${DAY}::date`,
      );
      return {
        appointments: appts.rows.map((r) => ({
          id: r.id,
          status: r.status,
          performerUserId: r.performer_user_id,
          customerId: r.customer_id,
          checkedInAt: r.ci ? new Date(r.ci).getTime() : null,
          completedAt: r.co ? new Date(r.co).getTime() : null,
        })),
        shifts: sh.rows.map((r) => ({
          userId: r.user_id,
          startMs: new Date(r.s).getTime(),
          endMs: new Date(r.e).getTime(),
        })),
      };
    });
    const expected = summarizeStaffActivity({ appointments, shifts });
    expect(expected.unassignedCount).toBe(report.totals.unassignedCount);
    expect(report.byPerformer).toEqual(
      expected.rows.map((r) => ({ ...r, name: expect.any(String) })),
    );
  });

  it('runs the same number of statements for 2 and for 20 performers', async () => {
    const f = await fixture();
    const count = () =>
      countStatements(/FROM appointments|FROM shifts|FROM appointment_status_history/, async () => {
        expect((await f.get()).status).toBe(200);
      });
    const before = await count();
    for (let i = 0; i < 18; i++) {
      const who = await signedIn(f.tenantId, `Extra ${i}`);
      await withTenant(f.tenantId, (tx) =>
        tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
          VALUES (${f.tenantId},${f.a},${who.userId})`),
      );
      await f.appointment(f.a, who.userId, 'confirmed', f.c3);
      await f.shift(f.a, who.userId, 9, 60);
    }
    expect(await count()).toBe(before);
    expect(before).toBe(1);
  });

  it('counts appointments by source within the branch, own and tenant scope', async () => {
    const f = await fixture();
    const g = await fixture(); // Another tenant.
    const day = '2026-02-12';
    const at = (h: number) => new Date(localDateTimeToUtcMs(day, h * 60, ZONE)).toISOString();
    const range = `from=${day}&to=${day}`;
    const none = { booking_link: 0, staff: 0, customer_app: 0, walk_in: 0 };
    await f.appointment(f.a, f.p1.userId, 'confirmed', f.c3, at(9));
    await f.appointment(f.b, f.p2.userId, 'confirmed', f.c3, at(10));
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,
        performer_user_id,status,source,created_by,starts_at,ends_at,blocked_until)
        VALUES (${uuidv7()},${f.tenantId},${f.c3},${f.a},${f.service},${f.p1.userId},'completed',
        'walk_in',${f.owner.userId},${at(11)}::timestamptz,
        ${at(11)}::timestamptz + interval '30 minutes',
        ${at(11)}::timestamptz + interval '30 minutes')`),
    );
    const report = await f.parsed(f.owner.token, range);
    expect(report.bySource).toEqual({ ...none, staff: 2, walk_in: 1 });
    const sum = (counts: Record<string, number>) =>
      Object.values(counts).reduce((total, n) => total + n, 0);
    expect(sum(report.bySource)).toBe(sum(report.totals.byStatus));
    const branchB = await f.parsed(f.owner.token, `${range}&branchIds=${f.b}`);
    expect(branchB.bySource).toEqual({ ...none, staff: 1 });
    expect((await f.parsed(f.manager.token, `${range}&branchIds=${f.b}`)).bySource).toEqual(none);
    expect((await f.parsed(f.p1.token, range)).bySource).toEqual({ ...none, staff: 1, walk_in: 1 });
    expect((await g.parsed(g.owner.token, range)).bySource).toEqual(none);
    expect((await f.parsed(f.owner.token, 'from=2025-03-01&to=2025-03-02')).bySource).toEqual(none);
  });
});
