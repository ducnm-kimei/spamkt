import { createHash, randomBytes } from 'node:crypto';
import { localDateTimeToUtcMs } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, expect, it, vi } from 'vitest';
import { HoldService } from '../../src/modules/booking/hold.service.js';
import { lockPerformers } from '../../src/modules/shift/shift.repository.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const service = new HoldService();
async function fixture() {
  const tenant = await createTestTenant();
  return withTenant(tenant, async (tx) => {
    const branch = uuid(),
      user = uuid(),
      svc = uuid(),
      role = uuid(),
      account = uuid();
    const date = (
      await tx.execute<{ date: string }>(sql`SELECT to_char(
      clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh' + interval '2 days','YYYY-MM-DD') AS date`)
    ).rows[0]!.date;
    await tx.execute(
      sql`INSERT INTO branches(id,tenant_id,name) VALUES (${branch},${tenant},'Race')`,
    );
    await tx.execute(sql`INSERT INTO users(id,tenant_id,full_name,email,status)
      VALUES (${user},${tenant},'P',${user + '@test.vn'},'active')`);
    await tx.execute(sql`INSERT INTO roles(id,tenant_id,name) VALUES (${role},${tenant},'Staff')`);
    await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id)
      VALUES (${uuid()},${tenant},${user},${role})`);
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes,cleanup_minutes)
      VALUES (${svc},${tenant},'Treatment',30,15)`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${tenant},${branch},${svc})`);
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${tenant},${branch},${user})`);
    await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
      VALUES (${tenant},${branch},${user},${svc})`);
    await tx.execute(sql`INSERT INTO branch_booking_settings(tenant_id,branch_id,min_lead_minutes,max_advance_days,use_shifts,slot_step_minutes)
      VALUES (${tenant},${branch},0,90,true,30)`);
    await tx.execute(sql`INSERT INTO branch_opening_hours(tenant_id,branch_id,weekday,opens_at,closes_at)
      SELECT ${tenant},${branch},n,'08:00','20:00' FROM generate_series(1,7) n`);
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${tenant},${branch},'zalo_personal',${user})`);
    const owners: string[] = [];
    for (let i = 0; i < 10; i++) {
      const customer = uuid(),
        conversation = uuid(),
        owner = uuid();
      await tx.execute(sql`INSERT INTO customers(id,tenant_id,primary_branch_id,source)
        VALUES (${customer},${tenant},${branch},'manual')`);
      await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
        VALUES (${conversation},${tenant},${account},${branch},'user',${customer},${customer},'new',now(),now())`);
      await tx.execute(sql`INSERT INTO booking_links(id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
        VALUES (${owner},${tenant},${customer},${branch},${conversation},'booking',
          ${createHash('sha256').update(randomBytes(32)).digest()},now()+interval '1 day',${user})`);
      owners.push(owner);
    }
    return { tenant, branch, user, svc, date, owners };
  });
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const at = (f: Fixture, minutes: number) =>
  localDateTimeToUtcMs(f.date, minutes, 'Asia/Ho_Chi_Minh');
const shift = (tx: Tx, f: Fixture, from = 540, until = 720) =>
  tx.execute(sql`INSERT INTO shifts(id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
    VALUES (${uuid()},${f.tenant},${f.branch},${f.user},${f.date}::date,
      ${new Date(at(f, from))},${new Date(at(f, until))},${f.user},1)`);
const hold = (f: Fixture, minutes = 540, owner = 0) =>
  service.createHold(f.tenant, {
    ownerId: f.owners[owner]!,
    branchId: f.branch,
    serviceId: f.svc,
    startsAt: at(f, minutes),
    performerUserId: f.user,
  });

it('returns the same status and code for an out-of-shift and occupied slot', async () => {
  const f = await fixture();
  await withTenant(f.tenant, (tx) => shift(tx, f));
  await expect(hold(f, 480)).rejects.toMatchObject({ status: 409, code: 'SLOT_UNAVAILABLE' });
  await hold(f);
  await expect(hold(f, 540, 1)).rejects.toMatchObject({ status: 409, code: 'SLOT_UNAVAILABLE' });
});

it.each(['delete', 'insert'] as const)(
  'rechecks shifts after waiting for a concurrent %s to commit',
  async (change) => {
    const f = await fixture();
    if (change === 'delete') await withTenant(f.tenant, (tx) => shift(tx, f));
    let release!: () => void;
    let ready!: (pid: number) => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = new Promise<number>((resolve) => {
      ready = resolve;
    });
    const writer = withTenant(f.tenant, async (tx) => {
      await lockPerformers(tx, [f.user]);
      if (change === 'delete') await tx.execute(sql`DELETE FROM shifts WHERE user_id=${f.user}`);
      else await shift(tx, f);
      ready((await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid);
      await released;
    });
    const pid = await Promise.race([
      held,
      writer.then(() => {
        throw new Error('Writer did not reach barrier');
      }),
    ]);
    const pending = Promise.allSettled([hold(f)]);
    try {
      await vi.waitFor(
        async () => {
          const waiting = await withTenant(
            f.tenant,
            async (tx) =>
              (
                await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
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
      await pending;
    }
    const [result] = await pending;
    if (change === 'delete')
      expect(result).toMatchObject({
        status: 'rejected',
        reason: { status: 409, code: 'SLOT_UNAVAILABLE' },
      });
    else
      expect(result).toMatchObject({
        status: 'fulfilled',
        value: { performerUserId: f.user, startsAt: at(f, 540) },
      });
  },
);

it('finishes 10 holds and 10 locked shift inserts without overlapping or uncovered holds', async () => {
  const f = await fixture();
  await withTenant(f.tenant, (tx) => shift(tx, f, 480, 540));
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0
        ? hold(f, 480 + (i / 2) * 60, i / 2)
        : withTenant(f.tenant, async (tx) => {
            await lockPerformers(tx, [f.user]);
            await shift(tx, f, 540 + Math.floor(i / 2) * 60, 600 + Math.floor(i / 2) * 60);
          }),
    ),
  );
  for (const [i, result] of results.entries()) {
    if (i % 2) expect(result.status).toBe('fulfilled');
    else if (result.status === 'rejected')
      expect(result.reason).toMatchObject({ status: 409, code: 'SLOT_UNAVAILABLE' });
  }
  expect(results.filter((r, i) => i % 2 === 0 && r.status === 'fulfilled').length).toBeGreaterThan(
    0,
  );
  await withTenant(f.tenant, async (tx) => {
    const rows = (
      await tx.execute<{ start: number; until: number; covered: boolean }>(sql`
      SELECT (extract(epoch FROM h.starts_at)*1000)::float8 AS start,
        (extract(epoch FROM h.blocked_until)*1000)::float8 AS until,
        EXISTS(SELECT 1 FROM shifts s WHERE s.user_id=h.performer_user_id AND s.branch_id=h.branch_id
          AND s.starts_at <= h.starts_at AND s.ends_at >= h.blocked_until) AS covered
      FROM appointment_holds h WHERE h.performer_user_id=${f.user}
        AND h.released_at IS NULL AND h.expires_at > clock_timestamp() ORDER BY h.starts_at`)
    ).rows;
    expect(rows).toHaveLength(
      results.filter((r, i) => i % 2 === 0 && r.status === 'fulfilled').length,
    );
    for (const [i, row] of rows.entries()) {
      expect(row.covered).toBe(true);
      if (i) expect(rows[i - 1]!.until).toBeLessThanOrEqual(row.start);
    }
  });
}, 30_000);
