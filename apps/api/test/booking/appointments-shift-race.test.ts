import { localDateTimeToUtcMs } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { fixture, json, withTenant } from './appointments-write.fixture.js';
import { lockPerformers } from '../../src/modules/shift/shift.repository.js';

let f: Awaited<ReturnType<typeof fixture>>;
const date = (offset = 0) => {
  const day = new Date(f.body.startsAt);
  day.setUTCDate(day.getUTCDate() + offset);
  return day.toISOString().slice(0, 10);
};
const at = (hour: number, minute = 0, offset = 0) =>
  localDateTimeToUtcMs(date(offset), hour * 60 + minute, 'Asia/Ho_Chi_Minh');
const shift = (tx: Parameters<typeof lockPerformers>[0], from: number, until: number, offset = 0) =>
  tx.execute(sql`INSERT INTO shifts(id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
    VALUES (${uuid()},${f.tenant},${f.branch},${f.actors.staff.userId},${date(offset)}::date,
      ${new Date(at(from, 0, offset))},${new Date(at(until, 0, offset))},${f.actors.owner.userId},1)`);

beforeAll(async () => {
  f = await fixture();
});
afterAll(async () => {
  await f?.close();
});

it('rechecks approved leave after waiting for the performer lock before confirmation', async () => {
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`UPDATE branch_booking_settings SET use_shifts=true WHERE branch_id=${f.branch}`,
    );
    await shift(tx, 9, 12);
  });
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
    await vi.waitFor(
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
  } finally {
    release();
    await writer;
  }
  const result = (await pending)[0]!;
  expect(result.status).toBe('fulfilled');
  if (result.status !== 'fulfilled') throw result.reason;
  const response = result.value;
  expect(response.status).toBe(409);
  expect(json(response.text).code).toBe('PERFORMER_OFF_SHIFT');
  const state = await withTenant(
    f.tenant,
    async (tx) => (await tx.execute(sql`SELECT status FROM appointments WHERE id=${id}`)).rows,
  );
  expect(state).toEqual([{ status: 'pending' }]);
});

it('serializes ten appointment POSTs and ten shift writes without uncovered allocations or deadlock', async () => {
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE branch_booking_settings SET use_shifts=true WHERE branch_id=${f.branch}`),
  );
  const posts = Array.from({ length: 10 }, (_, index) => {
    const hour = 8 + index;
    return f.call('owner', 'POST', '/appointments', {
      ...f.body,
      startsAt: new Date(at(hour, 0, 1)).toISOString(),
      performerUserId: f.actors.staff.userId,
      status: 'confirmed',
    });
  });
  const shifts = Array.from({ length: 10 }, (_, index) => {
    const hour = 8 + index;
    return withTenant(f.tenant, async (tx) => {
      await lockPerformers(tx, [f.actors.staff.userId]);
      await shift(tx, hour, hour + 1, 1);
    });
  });
  const [postResults, shiftResults] = await Promise.all([
    Promise.allSettled(posts),
    Promise.allSettled(shifts),
  ]);
  expect(postResults.filter((result) => result.status === 'rejected')).toEqual([]);
  expect(shiftResults.filter((result) => result.status === 'rejected')).toEqual([]);
  for (const result of postResults) {
    expect(result.status).toBe('fulfilled');
    if (result.status === 'fulfilled' && result.value.status !== 200)
      expect(json(result.value.text).code).toMatch(/^(SLOT_TAKEN|PERFORMER_OFF_SHIFT)$/);
  }
  const rows = await withTenant(f.tenant, async (tx) =>
    tx.execute<{ start: Date; until: Date; covered: boolean }>(sql`SELECT a.starts_at AS start,
      a.blocked_until AS until, EXISTS (SELECT 1 FROM shifts s WHERE s.user_id=a.performer_user_id
        AND s.branch_id=a.branch_id AND s.starts_at<=a.starts_at AND s.ends_at>=a.blocked_until) AS covered
      FROM appointments a WHERE a.branch_id=${f.branch} AND a.performer_user_id=${f.actors.staff.userId}
        AND a.status='confirmed' ORDER BY a.starts_at`),
  );
  for (const [index, row] of rows.rows.entries()) {
    expect(row.covered).toBe(true);
    if (index)
      expect(new Date(rows.rows[index - 1]!.until).getTime()).toBeLessThanOrEqual(
        new Date(row.start).getTime(),
      );
  }
}, 30_000);
