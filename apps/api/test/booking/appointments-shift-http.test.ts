import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { localDateTimeToUtcMs } from '@spamkt/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { send } from '../support/http.js';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
const baseDate = () => new Date(f.body.startsAt).toISOString().slice(0, 10);
const day = (offset: number) => {
  const date = new Date(`${baseDate()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};
const at = (offset: number, hour: number, minute = 0) =>
  new Date(localDateTimeToUtcMs(day(offset), hour * 60 + minute, 'Asia/Ho_Chi_Minh')).toISOString();
const setUseShifts = (enabled: boolean) =>
  withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE branch_booking_settings SET use_shifts=${enabled} WHERE branch_id=${f.branch}`,
    ),
  );
const addShift = (
  offset: number,
  userId = f.actors.staff.userId,
  from = 9,
  until = 12,
  branchId = f.branch,
) =>
  withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO shifts(id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
      VALUES (${uuid()},${f.tenant},${branchId},${userId},${day(offset)}::date,
        ${new Date(localDateTimeToUtcMs(day(offset), from * 60, 'Asia/Ho_Chi_Minh'))},
        ${new Date(localDateTimeToUtcMs(day(offset), until * 60, 'Asia/Ho_Chi_Minh'))},
        ${f.actors.owner.userId},1)`),
  );
const create = (offset: number, hour: number, performerUserId?: string, status?: string) =>
  f.call('owner', 'POST', '/appointments', {
    ...f.body,
    startsAt: at(offset, hour),
    performerUserId,
    ...(status ? { status } : {}),
  });
const errorCode = (reply: { text: string }) => json(reply.text).code;

beforeAll(async () => {
  f = await fixture();
  await setUseShifts(true);
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.tenant},${f.branch},${f.actors.owner.userId}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
      VALUES (${f.tenant},${f.branch},${f.actors.owner.userId},${f.service}) ON CONFLICT DO NOTHING`);
  });
});
afterAll(async () => {
  await f?.close();
});

it('keeps shifts disabled behavior and rejects an explicitly pinned off-shift performer', async () => {
  await setUseShifts(false);
  const legacy = await create(1, 14, f.actors.staff.userId);
  expect(legacy.status, legacy.text).toBe(200);

  await setUseShifts(true);
  await addShift(2);
  const onShift = await create(2, 10, f.actors.staff.userId);
  expect(onShift.status, onShift.text).toBe(200);
  await addShift(3);
  const offShift = await create(3, 14, f.actors.staff.userId);
  expect(offShift.status, offShift.text).toBe(409);
  expect(errorCode(offShift)).toBe('PERFORMER_OFF_SHIFT');
  const problem = json(offShift.text);
  delete problem.instance;
  delete problem.requestId;
  expect(
    Object.keys(problem).every((key) =>
      ['code', 'detail', 'status', 'title', 'type'].includes(key),
    ),
  ).toBe(true);
  expect(problem).toMatchObject({ type: 'about:blank', status: 409, code: 'PERFORMER_OFF_SHIFT' });
  expect(JSON.stringify(problem)).not.toMatch(
    /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i,
  );
  expect(offShift.text).not.toMatch(/private|reason|approved|nghỉ/i);
});

it('distinguishes approved leave, occupied time, and an unassigned slot with no on-shift performer', async () => {
  await addShift(4);
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO time_off_requests
    (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by,decided_by,decided_at,reason)
    VALUES (${uuid()},${f.tenant},${f.branch},${f.actors.staff.userId},
      ${new Date(localDateTimeToUtcMs(day(4), 9 * 60 + 30, 'Asia/Ho_Chi_Minh'))},
      ${new Date(localDateTimeToUtcMs(day(4), 10 * 60 + 30, 'Asia/Ho_Chi_Minh'))},
      'approved',${f.actors.staff.userId},${f.actors.owner.userId},now(),'private')`),
  );
  const leave = await create(4, 10, f.actors.staff.userId);
  expect(leave.status, leave.text).toBe(409);
  expect(errorCode(leave)).toBe('PERFORMER_OFF_SHIFT');

  await addShift(5);
  const first = await create(5, 10, f.actors.staff.userId);
  expect(first.status, first.text).toBe(200);
  const occupied = await create(5, 10, f.actors.staff.userId);
  expect(occupied.status).toBe(409);
  expect(errorCode(occupied)).toBe('SLOT_TAKEN');

  await addShift(6, f.actors.owner.userId, 13, 17);
  const noPerformer = await create(6, 14);
  expect(noPerformer.status).toBe(200);
  expect(json(noPerformer.text).performerUserId).toBe(f.actors.owner.userId);
  await addShift(6, f.actors.staff.userId);
  const nobodyOnShift = await create(6, 18);
  expect(nobodyOnShift.status).toBe(409);
  expect(errorCode(nobodyOnShift)).toBe('SLOT_TAKEN');
});

it('uses the shift guard for PATCH and confirm, including a replacement performer', async () => {
  await addShift(7);
  const created = await create(7, 10, f.actors.staff.userId, 'confirmed');
  expect(created.status, created.text).toBe(200);
  const id = json(created.text).id as string;
  const offShift = await f.call('owner', 'PATCH', `/appointments/${id}`, {
    version: 1,
    startsAt: at(7, 14),
  });
  expect(offShift.status).toBe(409);
  expect(errorCode(offShift)).toBe('PERFORMER_OFF_SHIFT');
  const moved = await f.call('owner', 'PATCH', `/appointments/${id}`, {
    version: 1,
    startsAt: at(7, 11),
  });
  expect(moved.status, moved.text).toBe(200);

  await addShift(8);
  const pending = await create(8, 10, f.actors.staff.userId, 'pending');
  expect(pending.status, pending.text).toBe(200);
  const pendingId = json(pending.text).id as string;
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`DELETE FROM shifts WHERE branch_id=${f.branch} AND user_id=${f.actors.staff.userId}
      AND work_date=${day(8)}::date`),
  );
  const rejected = await f.call('owner', 'POST', `/appointments/${pendingId}/confirm`, {
    version: 1,
  });
  expect(rejected.status).toBe(409);
  expect(errorCode(rejected)).toBe('PERFORMER_OFF_SHIFT');

  await addShift(8, f.actors.owner.userId, 9, 12);
  const reassigned = await f.call('owner', 'POST', `/appointments/${pendingId}/confirm`, {
    version: 1,
    performerUserId: f.actors.owner.userId,
  });
  expect(reassigned.status, reassigned.text).toBe(200);
});

it('checks a proposal against its new frame while preserving off-shift existing appointments', async () => {
  await setUseShifts(false);
  const first = await create(9, 18, f.actors.staff.userId, 'pending');
  expect(first.status, first.text).toBe(200);
  await setUseShifts(true);
  await addShift(9);
  const inside = await f.call('owner', 'POST', `/appointments/${json(first.text).id}/propose`, {
    version: 1,
    startsAt: at(9, 11),
  });
  expect(inside.status, inside.text).toBe(200);

  await setUseShifts(false);
  const second = await create(10, 18, f.actors.staff.userId, 'pending');
  expect(second.status, second.text).toBe(200);
  await setUseShifts(true);
  await addShift(10);
  const outside = await f.call('owner', 'POST', `/appointments/${json(second.text).id}/propose`, {
    version: 1,
    startsAt: at(10, 14),
  });
  expect(outside.status).toBe(409);
  expect(errorCode(outside)).toBe('PERFORMER_OFF_SHIFT');
});

it('does not use a shift assigned only to another branch', async () => {
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.tenant},${f.other},${f.actors.staff.userId}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
      VALUES (${f.tenant},${f.other},${f.actors.staff.userId},${f.service}) ON CONFLICT DO NOTHING`);
  });
  await addShift(11, f.actors.staff.userId, 9, 12, f.other);
  const reply = await create(11, 10, f.actors.staff.userId);
  expect(reply.status).toBe(409);
  expect(errorCode(reply)).toBe('PERFORMER_OFF_SHIFT');
});

it('keeps public proposal confirmation on SLOT_TAKEN when the performer shift is removed', async () => {
  const account = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking}',
      coalesce(settings->'booking','{}'::jsonb) || '{"publicEnabled":true}'::jsonb)`);
    await tx.execute(sql`INSERT INTO customer_identities
      (id,tenant_id,customer_id,kind,value,value_bidx)
      VALUES (${uuid()},${f.tenant},${f.customer},'phone','+84912345678',${randomBytes(32)})`);
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO conversations
      (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${uuid()},${f.tenant},${account},${f.branch},'user',${f.customer},${f.customer},'new',now(),now())`);
  });
  await addShift(12);
  const created = await create(12, 9, f.actors.staff.userId, 'pending');
  expect(created.status, created.text).toBe(200);
  const proposed = await f.call('owner', 'POST', `/appointments/${json(created.text).id}/propose`, {
    version: 1,
    startsAt: at(12, 11),
  });
  expect(proposed.status, proposed.text).toBe(200);
  const token = json(proposed.text).proposalLink as string;
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`DELETE FROM shifts WHERE branch_id=${f.branch} AND user_id=${f.actors.staff.userId}
      AND work_date=${day(12)}::date`),
  );
  const port = (f.app.getHttpServer().address() as AddressInfo).port;
  const reply = await send(
    port,
    'POST',
    `write.spa.localhost:${port}`,
    `/public/booking/${token}/proposal/confirm`,
    { body: '{}' },
  );
  expect(reply.status).toBe(409);
  expect(errorCode(reply)).toBe('SLOT_TAKEN');
  expect(reply.text).not.toMatch(/shift|off.shift/i);
});

it('accepts a pinned performer inside the weekly schedule and rejects one outside it', async () => {
  await setUseShifts(true);
  await withTenant(f.tenant, async (tx) => {
    const template = uuid();
    await tx.execute(sql`INSERT INTO shift_templates(id,tenant_id,branch_id,name)
      VALUES (${template},${f.tenant},${f.branch},'Weekly morning')`);
    await tx.execute(sql`INSERT INTO shift_template_segments
      (id,tenant_id,template_id,branch_id,position,starts_local,ends_local)
      VALUES (${uuid()},${f.tenant},${template},${f.branch},1,'09:00','12:00')`);
    await tx.execute(sql`INSERT INTO staff_weekly_schedules
      (id,tenant_id,branch_id,user_id,weekday,template_id)
      SELECT gen_random_uuid(),${f.tenant},${f.branch},${f.actors.staff.userId},n,${template}
      FROM generate_series(1,7) n`);
  });
  const inside = await create(13, 10, f.actors.staff.userId);
  expect(inside.status, inside.text).toBe(200);
  const outside = await create(13, 15, f.actors.staff.userId);
  expect(outside.status, outside.text).toBe(409);
  expect(errorCode(outside)).toBe('PERFORMER_OFF_SHIFT');
});

it('marks a busy on-shift performer overlappable and an off-shift one not', async () => {
  await setUseShifts(true);
  await addShift(20, f.actors.staff.userId, 9, 12);
  const booked = await create(20, 10, f.actors.staff.userId);
  expect(booked.status, booked.text).toBe(200);
  const date = day(20);
  const reply = await f.call(
    'owner',
    'GET',
    `/appointments/availability?branchId=${f.branch}&serviceId=${f.service}&date=${date}`,
    undefined,
  );
  expect(reply.status, reply.text).toBe(200);
  const slots = json(reply.text).slots as {
    startsAt: string;
    performers: { userId: string; free: boolean; overlappable: boolean }[];
  }[];
  const slot = slots.find((item) => item.startsAt === at(20, 10));
  expect(slot, JSON.stringify(slots.map((item) => item.startsAt))).toBeDefined();
  const byUser = new Map(slot!.performers.map((person) => [person.userId, person]));
  // Booked by an earlier appointment but on shift: staff may approve onto it after a reason.
  expect(byUser.get(f.actors.staff.userId)).toMatchObject({ free: false, overlappable: true });
  // No shift that day: nothing can make this performer available.
  expect(byUser.get(f.actors.owner.userId)).toMatchObject({ free: false, overlappable: false });
  // A free performer never needs an override.
  const free = slots.find((item) => item.startsAt === at(20, 11));
  expect(free?.performers.find((p) => p.userId === f.actors.staff.userId)).toMatchObject({
    free: true,
    overlappable: false,
  });
});
