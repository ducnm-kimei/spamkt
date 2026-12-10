import type { AddressInfo } from 'node:net';
import { localDateTimeToUtcMs } from '@spamkt/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { send } from '../support/http.js';
import { codeOf } from '../support/session-http.js';
import { fixture, json, sql, uuid, withTenant } from './appointments-write.fixture.js';

const path = '/appointments/affected';
const disabledBranch = uuid();
const approverRole = uuid();
const managerRole = uuid();
const ids = {
  covered: uuid(),
  off: uuid(),
  leave: uuid(),
  disabled: uuid(),
  other: uuid(),
  cancelled: uuid(),
};
let f: Awaited<ReturnType<typeof fixture>>;
let tomorrow: string;
let later: string;
let foreignBranch: string;
const call = (actor: keyof typeof f.actors, query = '') =>
  f.call(actor, 'GET', `${path}${query}`, undefined);
const at = (minutes: number) => new Date(localDateTimeToUtcMs(tomorrow, minutes));
const ends = (minutes: number) => at(minutes + 30);
const itemsOf = (text: string) => json(text).items as { appointmentId: string }[];
const shift = (id: string, start: number, end: number) => sql`INSERT INTO shifts
  (id, tenant_id, branch_id, user_id, work_date, starts_at, ends_at, created_by)
  VALUES (${id}, ${f.tenant}, ${f.branch}, ${f.actors.staff.userId}, ${tomorrow}::date,
    ${at(start)}, ${at(end)}, ${f.actors.owner.userId})`;

beforeAll(async () => {
  f = await fixture();
  await withTenant(f.tenant, async (tx) => {
    const { rows } = await tx.execute<{ tomorrow: string; later: string }>(sql`
      SELECT (day + 1)::text AS tomorrow, (day + 2)::text AS later
      FROM (SELECT (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS day) d`);
    ({ tomorrow, later } = rows[0]!);
    const performer = f.actors.staff.userId;
    const owner = f.actors.owner.userId;
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${disabledBranch}, ${f.tenant}, 'Shifts disabled')`);
    await tx.execute(
      sql`UPDATE branch_booking_settings SET use_shifts = true WHERE branch_id = ${f.branch}`,
    );
    await tx.execute(sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, use_shifts)
      VALUES (${f.tenant}, ${f.other}, true), (${f.tenant}, ${disabledBranch}, false)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${f.tenant}, ${disabledBranch}, ${f.service})`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${f.tenant}, ${f.other}, ${performer}), (${f.tenant}, ${disabledBranch}, ${performer})`);
    await tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id = ${f.actors.manager.userId}`);
    await tx.execute(sql`INSERT INTO roles (id, tenant_id, name)
      VALUES (${managerRole}, ${f.tenant}, 'Affected appointments manager'),
        (${approverRole}, ${f.tenant}, 'Approve everywhere')`);
    await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      VALUES (${f.tenant}, ${managerRole}, 'appointment.view', 'all'),
        (${f.tenant}, ${managerRole}, 'appointment.approve', 'branch'),
        (${f.tenant}, ${approverRole}, 'appointment.approve', 'all')`);
    await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
      VALUES (${uuid()}, ${f.tenant}, ${f.actors.manager.userId}, ${managerRole}, ${f.branch})`);
    await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id)
      VALUES (${uuid()}, ${f.tenant}, ${f.actors.createOnly.userId}, ${approverRole})`);
    await tx.execute(shift(uuid(), 9 * 60, 12 * 60));
    // Approved leave applies to the performer across branches.
    await tx.execute(sql`INSERT INTO time_off_requests
      (id, tenant_id, branch_id, user_id, starts_at, ends_at, status, requested_by, decided_by, decided_at, reason)
      VALUES (${uuid()}, ${f.tenant}, ${f.other}, ${performer}, ${at(630)}, ${at(660)},
        'approved', ${performer}, ${owner}, now(), 'private leave reason')`);
    for (const [id, branchId, start, status] of [
      [ids.covered, f.branch, 600, 'pending'],
      [ids.off, f.branch, 840, 'confirmed'],
      [ids.leave, f.branch, 630, 'checked_in'],
      [ids.disabled, disabledBranch, 900, 'pending'],
      [ids.other, f.other, 900, 'pending'],
      [ids.cancelled, f.branch, 960, 'cancelled'],
    ] as const) {
      await tx.execute(sql`INSERT INTO appointments
        (id, tenant_id, branch_id, customer_id, service_id, performer_user_id,
          starts_at, ends_at, blocked_until, status, source, created_by, contact_name, contact_phone_e164)
        VALUES (${id}, ${f.tenant}, ${branchId}, ${f.customer}, ${f.service}, ${performer},
          ${at(start)}, ${ends(start)}, ${ends(start)}, ${status}, 'staff', ${owner}, 'Private contact', '+84912345678')`);
    }
  });
  await withTenant(f.foreignTenant, async (tx) => {
    const { rows } = await tx.execute<{ branchId: string }>(sql`SELECT branch_id::text AS "branchId"
      FROM appointments WHERE id = ${f.foreignAppointment}`);
    foreignBranch = rows[0]!.branchId;
    const userId = f.actors.foreign.userId;
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${f.foreignTenant}, ${foreignBranch}, ${userId})`);
    await tx.execute(sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, use_shifts)
      VALUES (${f.foreignTenant}, ${foreignBranch}, true)`);
    await tx.execute(sql`UPDATE appointments SET status = 'pending', performer_user_id = ${userId},
      starts_at = ${at(840)}, ends_at = ${ends(840)}, blocked_until = ${ends(840)}
      WHERE id = ${f.foreignAppointment}`);
  });
});

afterAll(async () => f?.close());

it('returns only affected occupying appointments, ordered by start with a minimal payload', async () => {
  const reply = await call('owner', `?from=${tomorrow}&to=${tomorrow}`);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toContain('no-store');
  const item = (
    appointmentId: string,
    branchId: string,
    start: number,
    status: string,
    reason: string,
  ) => ({
    appointmentId,
    branchId,
    performerUserId: f.actors.staff.userId,
    status,
    startsAt: at(start).toISOString(),
    blockedUntil: ends(start).toISOString(),
    reason,
  });
  expect(json(reply.text)).toEqual({
    items: [
      item(ids.leave, f.branch, 630, 'checked_in', 'time_off'),
      item(ids.off, f.branch, 840, 'confirmed', 'off_shift'),
      item(ids.other, f.other, 900, 'pending', 'off_shift'),
    ],
    count: 3,
    truncated: false,
  });
  expect(reply.text).not.toMatch(
    /Private customer|Private contact|0912345678|84912345678|private leave reason/,
  );
});

it('intersects permissions and returns the same scoped 404 for hidden and unknown branches', async () => {
  const manager = await call('manager');
  expect(manager.status, manager.text).toBe(200);
  expect(itemsOf(manager.text).map((item) => item.appointmentId)).toEqual([ids.leave, ids.off]);
  const unknown = await call('manager', `?branchId=${uuid()}`);
  expect(codeOf(unknown)).toBe('404 NOT_FOUND');
  const problem = (text: string) => {
    const body = json(text);
    delete body.instance;
    delete body.requestId;
    return body;
  };
  for (const branch of [f.other, foreignBranch, 'abc']) {
    const hidden = await call('manager', `?branchId=${branch}`);
    expect(codeOf(hidden)).toBe('404 NOT_FOUND');
    expect(problem(hidden.text)).toEqual(problem(unknown.text));
  }
  const foreign = await call('foreign');
  expect(foreign.status, foreign.text).toBe(200);
  expect(itemsOf(foreign.text).map((item) => item.appointmentId)).toEqual([f.foreignAppointment]);
});

it('requires authentication and both permissions, including after role revocation', async () => {
  const port = (f.app.getHttpServer().address() as AddressInfo).port;
  expect(codeOf(await send(port, 'GET', `write.spa.localhost:${port}`, path))).toBe(
    '401 AUTH_UNAUTHENTICATED',
  );
  expect(codeOf(await call('createOnly'))).toBe('403 PERMISSION_DENIED');
  expect(codeOf(await call('sale'))).toBe('403 PERMISSION_DENIED');
  expect((await call('manager')).status).toBe(200);
  const userId = f.actors.manager.userId;
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id = ${userId}`),
  );
  try {
    expect(codeOf(await call('manager'))).toBe('403 PERMISSION_DENIED');
  } finally {
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`INSERT INTO user_branch_roles
      (id, tenant_id, user_id, role_id, branch_id)
      VALUES (${uuid()}, ${f.tenant}, ${userId}, ${managerRole}, ${f.branch})`),
    );
  }
});

it('recalculates when a shift is restored', async () => {
  const id = uuid();
  await withTenant(f.tenant, (tx) => tx.execute(shift(id, 840, 900)));
  try {
    const reply = await call('owner', `?branchId=${f.branch}`);
    expect(reply.status, reply.text).toBe(200);
    expect(itemsOf(reply.text).map((item) => item.appointmentId)).toEqual([ids.leave]);
  } finally {
    await withTenant(f.tenant, (tx) => tx.execute(sql`DELETE FROM shifts WHERE id = ${id}`));
  }
});

it('rejects invalid queries and returns an empty result for a branch without affected appointments', async () => {
  for (const query of ['?from=2026-01-01&to=2026-03-01', '?foo=1']) {
    expect(codeOf(await call('owner', query))).toBe('422 BAD_REQUEST');
  }
  const reply = await call('owner', `?branchId=${disabledBranch}`);
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text)).toEqual({ items: [], count: 0, truncated: false });
});

it.each([
  ['far in the future', 3650, 422],
  ['before today', -1, 422],
  ['exactly 30 days ahead', 30, 200],
])('validates a to-only query ending %s', async (_label, days, status) => {
  const { rows } = await withTenant(f.tenant, (tx) =>
    tx.execute<{ endDate: string }>(sql`
      SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + ${days}::integer)::text
        AS "endDate"`),
  );
  const reply = await call('owner', `?to=${rows[0]!.endDate}`);
  expect(reply.status, reply.text).toBe(status);
  if (status === 422) expect(codeOf(reply)).toBe('422 BAD_REQUEST');
});

it('caps items at 200 and counts all 201 affected appointments', async () => {
  const start = new Date(localDateTimeToUtcMs(later, 0));
  const ids = Array.from({ length: 201 }, () => uuid());
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO appointments
    (id, tenant_id, branch_id, customer_id, service_id, performer_user_id,
      starts_at, ends_at, blocked_until, status, source, created_by)
    SELECT id, ${f.tenant}, ${f.branch}, ${f.customer}, ${f.service}, ${f.actors.staff.userId},
      ${start}::timestamptz + (n - 1) * interval '5 minutes',
      ${start}::timestamptz + n * interval '5 minutes',
      ${start}::timestamptz + n * interval '5 minutes', 'confirmed', 'staff', ${f.actors.owner.userId}
    FROM unnest(${sql.param(ids)}::uuid[]) WITH ORDINALITY AS a(id, n)`),
  );
  try {
    const reply = await call('owner', `?from=${later}&to=${later}`);
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toMatchObject({ count: 201, truncated: true });
    expect(itemsOf(reply.text).map((item) => item.appointmentId)).toEqual(ids.slice(0, 200));
  } finally {
    await withTenant(f.tenant, (tx) =>
      tx.execute(
        sql`UPDATE appointments SET status = 'cancelled' WHERE id = ANY(${sql.param(ids)}::uuid[])`,
      ),
    );
  }
});

it('does not report an appointment covered by the weekly schedule and reports one outside it', async () => {
  const template = uuid();
  const covered = uuid();
  const outside = uuid();
  const atLater = (minutes: number) => new Date(localDateTimeToUtcMs(later, minutes));
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO shift_templates(id,tenant_id,branch_id,name)
      VALUES (${template},${f.tenant},${f.branch},'Weekly morning')`);
    await tx.execute(sql`INSERT INTO shift_template_segments
      (id,tenant_id,template_id,branch_id,position,starts_local,ends_local)
      VALUES (${uuid()},${f.tenant},${template},${f.branch},1,'09:00','12:00')`);
    await tx.execute(sql`INSERT INTO staff_weekly_schedules
      (id,tenant_id,branch_id,user_id,weekday,template_id)
      SELECT gen_random_uuid(),${f.tenant},${f.branch},${f.actors.staff.userId},n,${template}
      FROM generate_series(1,7) n`);
    for (const [id, minutes] of [
      [covered, 600],
      [outside, 900],
    ] as const)
      await tx.execute(sql`INSERT INTO appointments
        (id,tenant_id,branch_id,customer_id,service_id,performer_user_id,
          starts_at,ends_at,blocked_until,status,source,created_by)
        VALUES (${id},${f.tenant},${f.branch},${f.customer},${f.service},${f.actors.staff.userId},
          ${atLater(minutes)},${atLater(minutes + 30)},${atLater(minutes + 35)},
          'confirmed','staff',${f.actors.owner.userId})`);
  });
  const reply = await call('owner', `?branchId=${f.branch}&from=${later}&to=${later}`);
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text)).toEqual({
    items: [
      {
        appointmentId: outside,
        branchId: f.branch,
        performerUserId: f.actors.staff.userId,
        status: 'confirmed',
        startsAt: atLater(900).toISOString(),
        blockedUntil: atLater(935).toISOString(),
        reason: 'off_shift',
      },
    ],
    count: 1,
    truncated: false,
  });

  // A non-overlapping exception at B still replaces A's weekly hours for the entire day.
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO shifts
      (id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by)
      VALUES (${uuid()},${f.tenant},${f.other},${f.actors.staff.userId},${later}::date,
        ${atLater(480)},${atLater(540)},${f.actors.owner.userId})`),
  );
  const exception = await call('owner', `?branchId=${f.branch}&from=${later}&to=${later}`);
  expect(exception.status, exception.text).toBe(200);
  expect(itemsOf(exception.text).map((item) => item.appointmentId)).toEqual([covered, outside]);
});
