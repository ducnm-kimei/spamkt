import { localDateTimeToUtcMs } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { lockPerformers } from '../../src/modules/shift/shift.repository.js';
import { fixture, json, withTenant } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
const date = (offset = 0) => {
  const day = new Date(f.body.startsAt);
  day.setUTCDate(day.getUTCDate() + offset);
  return day.toISOString().slice(0, 10);
};
const at = (hour: number, minute = 0, offset = 0) =>
  localDateTimeToUtcMs(date(offset), hour * 60 + minute, 'Asia/Ho_Chi_Minh');
const waitForBlock = (pid: number) =>
  vi.waitFor(
    async () => {
      const waiting = await withTenant(
        f.tenant,
        async (tx) =>
          (
            await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE usename=current_user AND wait_event_type='Lock'
                AND ${pid}::int = ANY(pg_blocking_pids(pid))`)
          ).rows[0]!.n,
      );
      expect(waiting).toBeGreaterThan(0);
    },
    { timeout: 5000, interval: 20 },
  );

beforeAll(async () => {
  f = await fixture();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`UPDATE branch_booking_settings SET use_shifts=true WHERE branch_id=${f.branch}`,
    );
    const template = uuid();
    await tx.execute(sql`INSERT INTO shift_templates(id,tenant_id,branch_id,name)
      VALUES (${template},${f.tenant},${f.branch},'Weekly full day')`);
    await tx.execute(sql`INSERT INTO shift_template_segments
      (id,tenant_id,template_id,branch_id,position,starts_local,ends_local)
      VALUES (${uuid()},${f.tenant},${template},${f.branch},1,'08:00','20:00')`);
    await tx.execute(sql`INSERT INTO staff_weekly_schedules
      (id,tenant_id,branch_id,user_id,weekday,template_id)
      SELECT gen_random_uuid(),${f.tenant},${f.branch},${f.actors.staff.userId},n,${template}
      FROM generate_series(1,7) n`);
  });
});
afterAll(async () => {
  await f?.close();
});

it('rechecks approved leave over a weekly schedule after waiting for the performer lock', async () => {
  const created = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    startsAt: new Date(at(10)).toISOString(),
    performerUserId: f.actors.staff.userId,
    status: 'pending',
  });
  expect(created.status, created.text).toBe(200);
  const id = json(created.text).id as string;
  let release!: () => void;
  let ready!: (pid: number) => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const held = new Promise<number>((resolve) => (ready = resolve));
  const writer = withTenant(f.tenant, async (tx) => {
    await lockPerformers(tx, [f.actors.staff.userId]);
    await tx.execute(sql`INSERT INTO time_off_requests
      (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by,decided_by,decided_at,reason)
      VALUES (${uuid()},${f.tenant},${f.branch},${f.actors.staff.userId},${new Date(at(9, 30))},
        ${new Date(at(10, 30))},'approved',${f.actors.staff.userId},${f.actors.owner.userId},now(),'private')`);
    ready((await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid);
    await released;
  });
  const pid = await held;
  const pending = Promise.allSettled([
    f.call('owner', 'POST', `/appointments/${id}/confirm`, { version: 1 }),
  ]);
  try {
    await waitForBlock(pid);
  } finally {
    release();
    await writer;
  }
  const result = (await pending)[0]!;
  expect(result.status).toBe('fulfilled');
  if (result.status !== 'fulfilled') throw result.reason;
  expect(result.value.status, result.value.text).toBe(409);
  expect(json(result.value.text).code).toBe('PERFORMER_OFF_SHIFT');
  const state = await withTenant(
    f.tenant,
    async (tx) => (await tx.execute(sql`SELECT status FROM appointments WHERE id=${id}`)).rows,
  );
  expect(state).toEqual([{ status: 'pending' }]);
});

it('applies a day exception written under the performer lock before a racing create', async () => {
  let release!: () => void;
  let ready!: (pid: number) => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const held = new Promise<number>((resolve) => (ready = resolve));
  const writer = withTenant(f.tenant, async (tx) => {
    await lockPerformers(tx, [f.actors.staff.userId]);
    await tx.execute(sql`INSERT INTO shifts
      (id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
      VALUES (${uuid()},${f.tenant},${f.branch},${f.actors.staff.userId},${date(1)}::date,
        ${new Date(at(8, 0, 1))},${new Date(at(12, 0, 1))},${f.actors.owner.userId},1)`);
    ready((await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid);
    await released;
  });
  const pid = await held;
  const pending = Promise.allSettled([
    f.call('owner', 'POST', '/appointments', {
      ...f.body,
      startsAt: new Date(at(15, 0, 1)).toISOString(),
      performerUserId: f.actors.staff.userId,
      status: 'confirmed',
    }),
  ]);
  try {
    await waitForBlock(pid);
  } finally {
    release();
    await writer;
  }
  const result = (await pending)[0]!;
  expect(result.status).toBe('fulfilled');
  if (result.status !== 'fulfilled') throw result.reason;
  expect(result.value.status, result.value.text).toBe(409);
  expect(json(result.value.text).code).toBe('PERFORMER_OFF_SHIFT');
  const appointments = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(sql`SELECT id FROM appointments WHERE branch_id=${f.branch}
        AND starts_at=${new Date(at(15, 0, 1))}`)
      ).rows,
  );
  expect(appointments).toEqual([]);
});
