import type { AddressInfo } from 'node:net';
import { localDayUtcRange, maskPhone } from '@spamkt/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDatabase } from '../../src/platform/db/index.js';
import type { MeTodayDto } from '../../src/modules/booking/me-today-dto.js';
import { send } from '../support/http.js';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let today: string;
let fromMs: number;
const phone = '+84912345678';
const appointmentsOf = (text: string) => json(text).appointments as MeTodayDto['appointments'];
const day = (offset: number) =>
  new Date(Date.parse(today) + offset * 86_400_000).toISOString().slice(0, 10);
const at = (minutes: number) => new Date(fromMs + minutes * 60_000);
const get = (actor: keyof typeof f.actors, requestId = uuid()) => {
  const port = (f.app.getHttpServer().address() as AddressInfo).port;
  return send(
    port,
    'GET',
    `${actor === 'foreign' ? 'foreign' : 'write'}.spa.localhost:${port}`,
    '/me/today',
    {
      headers: {
        authorization: `Bearer ${f.actors[actor].token}`,
        'x-request-id': requestId,
      },
    },
  );
};
const addAppointment = async (
  minutes = 600,
  userId = f.actors.staff.userId,
  status = 'confirmed',
  branchId = f.branch,
) => {
  const id = uuid();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO appointments
    (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,
      starts_at,ends_at,blocked_until,status,source,created_by,contact_phone_e164,customer_note,internal_note)
    VALUES (${id},${f.tenant},${f.customer},${branchId},${f.service},${userId},
      ${branchId === f.branch ? f.resource : null},${at(minutes)},${at(minutes + 30)},
      ${at(minutes + 35)},${status},'staff',${f.actors.owner.userId},
      ${phone},'private skin note','private health note')`),
  );
  return id;
};
const addShift = (offset: number, userId = f.actors.staff.userId, branchId = f.branch) =>
  withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO shifts
    (id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by)
    VALUES (${uuid()},${f.tenant},${branchId},${userId},${day(offset)}::date,
      ${at(offset * 1440 + 480)},${at(offset * 1440 + 1020)},${f.actors.owner.userId})`),
  );
const addLeave = (
  status: string,
  start: number,
  end: number,
  userId = f.actors.staff.userId,
  branchId = f.branch,
) =>
  withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO time_off_requests
    (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by,decided_by,decided_at,reason)
    VALUES (${uuid()},${f.tenant},${branchId},${userId},${at(start)},${at(end)},${status},
      ${userId},${status === 'pending' ? null : f.actors.owner.userId},
      ${status === 'pending' ? null : new Date()},'private leave reason')`),
  );
const addWeeklySchedule = (workingToday: boolean) =>
  withTenant(f.tenant, async (tx) => {
    const templateId = uuid();
    await tx.execute(
      sql`UPDATE branch_booking_settings SET use_shifts=true WHERE branch_id=${f.branch}`,
    );
    await tx.execute(sql`INSERT INTO shift_templates (id, tenant_id, branch_id, name)
      VALUES (${templateId}, ${f.tenant}, ${f.branch}, 'Weekly full day')`);
    await tx.execute(sql`INSERT INTO shift_template_segments
      (id, tenant_id, template_id, branch_id, position, starts_local, ends_local)
      VALUES (${uuid()}, ${f.tenant}, ${templateId}, ${f.branch}, 1, '08:00', '20:00')`);
    await tx.execute(sql`INSERT INTO staff_weekly_schedules
      (id, tenant_id, branch_id, user_id, weekday, template_id)
      SELECT gen_random_uuid(), ${f.tenant}, ${f.branch}, ${f.actors.staff.userId}, n,
        CASE WHEN (n = extract(isodow FROM ${today}::date)) = ${workingToday}
          THEN ${templateId}::uuid END
      FROM generate_series(1, 7) AS days(n)`);
  });

beforeEach(async () => {
  // app.close() closes the shared pool; fixture() seeds before its next app is created.
  openDatabase();
  f = await fixture();
  today = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{ today: string }>(sql`SELECT
          (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today`)
      ).rows[0]!.today,
  );
  fromMs = localDayUtcRange(today)[0];
  await withTenant(f.tenant, async (tx) => {
    for (const userId of [f.actors.owner.userId, f.actors.manager.userId])
      await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
        VALUES (${f.tenant},${f.branch},${userId}),(${f.tenant},${f.other},${userId})
        ON CONFLICT DO NOTHING`);
    const role = uuid();
    await tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id=${f.actors.sale.userId}`);
    await tx.execute(
      sql`INSERT INTO roles(id,tenant_id,name) VALUES (${role},${f.tenant},'View without shifts')`,
    );
    await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
      VALUES (${f.tenant},${role},'appointment.view','all')`);
    await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
      VALUES (${uuid()},${f.tenant},${f.actors.sale.userId},${role},${f.branch})`);
  });
});
afterEach(async () => {
  await f?.close();
});

it('returns only my appointments in time order, masks phones and omits sensitive notes', async () => {
  const later = await addAppointment(660);
  const earlier = await addAppointment(600);
  await addAppointment(720, f.actors.owner.userId);
  const reply = await get('staff');
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  const body = json(reply.text);
  expect(body.date).toBe(today);
  const appointments = appointmentsOf(reply.text);
  expect(appointments.map((a) => a.id)).toEqual([earlier, later]);
  expect(appointments[0]).toMatchObject({
    performerAckAt: null,
    resourceName: 'Room',
    contactPhoneE164: maskPhone(phone),
    startsAt: at(600).toISOString(),
  });
  expect(Object.keys(appointments[0]!).sort()).toEqual(
    [
      'id',
      'branchId',
      'startsAt',
      'endsAt',
      'status',
      'version',
      'serviceName',
      'resourceId',
      'resourceName',
      'customer',
      'contactPhoneE164',
      'performerAckAt',
    ].sort(),
  );
  expect(reply.text).not.toContain(phone);
  expect(reply.text).not.toMatch(/customerNote|internalNote|private skin|private health/);
});

it('restricts even an owner with all scope to their own performer id', async () => {
  await addAppointment();
  const mine = await addAppointment(660, f.actors.owner.userId);
  const reply = await get('owner');
  expect(reply.status, reply.text).toBe(200);
  expect(appointmentsOf(reply.text).map((a) => a.id)).toEqual([mine]);
});

it.each(['createOnly', 'sale'] as const)('requires both view permissions for %s', async (actor) => {
  const reply = await get(actor);
  expect(reply.status, reply.text).toBe(403);
  expect(json(reply.text).code).toBe('PERMISSION_DENIED');
});

it('isolates tenants and returns empty collections', async () => {
  await addAppointment();
  await addShift(0);
  await addLeave('approved', 540, 600);
  const reply = await get('foreign');
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text)).toEqual({
    date: today,
    appointments: [],
    shifts: [],
    timeOff: [],
    offToday: null,
  });
});

it('intersects my performer id with branch view scope', async () => {
  await addAppointment(600, f.actors.manager.userId);
  const visible = await addAppointment(660, f.actors.manager.userId, 'confirmed', f.other);
  const reply = await get('manager');
  expect(reply.status, reply.text).toBe(200);
  expect(appointmentsOf(reply.text).map((a) => a.id)).toEqual([visible]);
});

it('uses Vietnam midnight boundaries and excludes pending and cancelled appointments', async () => {
  await addAppointment(-31);
  // A one-minute appointment ends exactly at midnight without overlapping today's first slot.
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE appointments
      SET starts_at=${at(-1)},ends_at=${at(0)},blocked_until=${at(0)}`),
  );
  const midnight = await addAppointment(0);
  await addAppointment(1440);
  await addAppointment(600, undefined, 'pending');
  await addAppointment(660, undefined, 'cancelled');
  const reply = await get('staff');
  expect(reply.status, reply.text).toBe(200);
  expect(appointmentsOf(reply.text).map((a) => a.id)).toEqual([midnight]);
});

it('includes each supported appointment status', async () => {
  const statuses = ['confirmed', 'checked_in', 'in_progress', 'completed', 'no_show'];
  for (const [index, status] of statuses.entries())
    await addAppointment(480 + index * 60, undefined, status);
  const reply = await get('staff');
  expect(reply.status, reply.text).toBe(200);
  expect(appointmentsOf(reply.text).map((a) => a.status)).toEqual(statuses);
});

it('returns the acknowledgement timestamp as ISO', async () => {
  const id = await addAppointment();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE appointments SET
      performer_ack_at=${at(550)},performer_ack_by=${f.actors.staff.userId} WHERE id=${id}`),
  );
  const reply = await get('staff');
  expect(reply.status, reply.text).toBe(200);
  expect(appointmentsOf(reply.text)[0]!.performerAckAt).toBe(at(550).toISOString());
});

it('returns only my shifts today and tomorrow', async () => {
  for (const offset of [-1, 0, 1, 2]) await addShift(offset);
  await addShift(0, f.actors.owner.userId);
  const reply = await get('staff');
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text).shifts).toEqual(
    [0, 1].map((offset) => ({
      branchId: f.branch,
      workDate: day(offset),
      startsAt: at(offset * 1440 + 480).toISOString(),
      endsAt: at(offset * 1440 + 1020).toISOString(),
    })),
  );
});

it('returns approved and pending leave without reasons and prioritizes approved leave today', async () => {
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE branch_booking_settings SET use_shifts=true`),
  );
  await addLeave('approved', 540, 600);
  await addLeave('pending', 1500, 1560);
  await addLeave('rejected', 700, 760);
  await addLeave('approved', 800, 860, f.actors.owner.userId);
  await addLeave('approved', -60, 0);
  await addLeave('approved', 2880, 2940);
  const reply = await get('staff');
  expect(reply.status, reply.text).toBe(200);
  const body = json(reply.text);
  expect(body.offToday).toBe('time_off');
  expect(body.timeOff).toEqual([
    {
      branchId: f.branch,
      startsAt: at(540).toISOString(),
      endsAt: at(600).toISOString(),
      status: 'approved',
    },
    {
      branchId: f.branch,
      startsAt: at(1500).toISOString(),
      endsAt: at(1560).toISOString(),
      status: 'pending',
    },
  ]);
  expect(reply.text).not.toMatch(/reason|private leave/);
});

it('keeps the leave banner off when a scheduled shift and partial approved leave coexist', async () => {
  await addShift(0);
  const appointment = await addAppointment(660);
  await addLeave('approved', 540, 600);
  const reply = await get('staff');
  expect(reply.status, reply.text).toBe(200);
  const body = json(reply.text);
  expect(body.offToday).toBeNull();
  expect(body.shifts).toHaveLength(1);
  expect(body.timeOff).toHaveLength(1);
  expect(appointmentsOf(reply.text).map((row) => row.id)).toEqual([appointment]);
});

it('filters my shifts and leave by shift.view branch scope before calculating offToday', async () => {
  const userId = f.actors.staff.userId;
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.tenant},${f.other},${userId})`),
  );
  // The technician has shift.view at A only, despite being a performer at B too.
  await addShift(0, userId, f.other);
  await addLeave('approved', 540, 600, userId, f.other);
  const hidden = await get('staff');
  expect(hidden.status, hidden.text).toBe(200);
  expect(json(hidden.text)).toMatchObject({ shifts: [], timeOff: [], offToday: null });
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE branch_booking_settings SET use_shifts=true WHERE branch_id=${f.branch}`),
  );
  const noVisibleShift = await get('staff');
  expect(noVisibleShift.status, noVisibleShift.text).toBe(200);
  expect(json(noVisibleShift.text)).toMatchObject({
    shifts: [],
    timeOff: [],
    offToday: 'no_shift',
  });
  await addLeave('approved', 660, 720);
  const visibleLeave = await get('staff');
  expect(visibleLeave.status, visibleLeave.text).toBe(200);
  expect(json(visibleLeave.text).offToday).toBe('time_off');
  expect(json(visibleLeave.text).timeOff).toEqual([
    {
      branchId: f.branch,
      startsAt: at(660).toISOString(),
      endsAt: at(720).toISOString(),
      status: 'approved',
    },
  ]);
});

it('reports no_shift only when active membership requires shifts and today has none', async () => {
  await addShift(1);
  await addLeave('pending', 540, 600);
  await addLeave('approved', 1500, 1560);
  expect(json((await get('staff')).text).offToday).toBeNull();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE branch_booking_settings SET use_shifts=true`),
  );
  expect(json((await get('staff')).text).offToday).toBe('no_shift');
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE branch_performers SET status='inactive' WHERE user_id=${f.actors.staff.userId}`,
    ),
  );
  expect(json((await get('staff')).text).offToday).toBeNull();
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE branch_performers SET status='active' WHERE user_id=${f.actors.staff.userId}`,
    ),
  );
  await addShift(0);
  const reply = await get('staff');
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text).offToday).toBeNull();
  expect(json(reply.text).appointments).toEqual([]);
});

it('reports no offToday when the weekly schedule covers today', async () => {
  await addWeeklySchedule(true);
  const reply = await get('staff');
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text)).toMatchObject({ offToday: null, shifts: [] });
});

it('reports time_off over a weekly schedule when approved leave covers today', async () => {
  await addWeeklySchedule(true);
  await addLeave('approved', 0, 1440);
  const reply = await get('staff');
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text).offToday).toBe('time_off');
});

it('reports no_shift when the weekly schedule is empty today', async () => {
  await addWeeklySchedule(false);
  const reply = await get('staff');
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text)).toMatchObject({ offToday: 'no_shift', shifts: [] });
});

it('audits a full phone once per customer in the request', async () => {
  await addAppointment(600, f.actors.owner.userId);
  await addAppointment(660, f.actors.owner.userId);
  const requestId = uuid();
  const reply = await get('owner', requestId);
  expect(reply.status, reply.text).toBe(200);
  expect(appointmentsOf(reply.text)[0]!.contactPhoneE164).toBe(phone);
  const audit = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(sql`
        SELECT object_id::text AS id FROM audit_logs WHERE action='customer.phone_viewed'
          AND actor_id=${f.actors.owner.userId} AND request_id=${requestId}`)
      ).rows,
  );
  expect(audit).toEqual([{ id: f.customer }]);
});
