import { computeAvailableSlots, evaluateSlot, localDateTimeToUtcMs } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { loadAvailabilityInput } from '../../src/modules/booking/availability.repository.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const date = '2030-02-01';
const at = (minutes: number) => localDateTimeToUtcMs(date, minutes, 'Asia/Ho_Chi_Minh');
const openingHours = (tx: Tx, tenant: string, branch: string) =>
  tx.execute(sql`INSERT INTO branch_opening_hours(tenant_id,branch_id,weekday,opens_at,closes_at)
    SELECT ${tenant},${branch},n,'08:00','20:00' FROM generate_series(1,7) n`);
async function fixture(tx: Tx, tenant: string, settings = true) {
  const branch = uuid(),
    other = uuid(),
    service = uuid(),
    p = uuid(),
    q = uuid(),
    role = uuid();
  await tx.execute(sql`INSERT INTO branches(id,tenant_id,name) VALUES
    (${branch},${tenant},'A'),(${other},${tenant},'B')`);
  await tx.execute(sql`INSERT INTO roles(id,tenant_id,name) VALUES (${role},${tenant},'Staff')`);
  for (const user of [p, q]) {
    await tx.execute(sql`INSERT INTO users(id,tenant_id,full_name,email,status)
      VALUES (${user},${tenant},'Performer',${user + '@test.vn'},'active')`);
    await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id)
      VALUES (${uuid()},${tenant},${user},${role})`);
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${tenant},${branch},${user}),(${tenant},${other},${user})`);
  }
  await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes,cleanup_minutes)
    VALUES (${service},${tenant},'Treatment',30,15)`);
  await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
    VALUES (${tenant},${branch},${service})`);
  await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
    VALUES (${tenant},${branch},${p},${service}),(${tenant},${branch},${q},${service})`);
  if (settings)
    await tx.execute(sql`INSERT INTO branch_booking_settings(tenant_id,branch_id,use_shifts,slot_step_minutes)
    VALUES (${tenant},${branch},true,30)`);
  // The opening-hours overlap trigger requires a settings row before any hours are inserted.
  if (settings) await openingHours(tx, tenant, branch);
  return { tenant, branch, other, service, p, q };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const shift = (tx: Tx, f: Fixture, branch = f.branch, user = f.p) =>
  tx.execute(sql`INSERT INTO shifts(id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
    VALUES (${uuid()},${f.tenant},${branch},${user},${date}::date,
      ${new Date(at(540))},${new Date(at(720))},${f.p},1)`);
const leave = (tx: Tx, f: Fixture, status = 'approved', branch = f.branch) =>
  tx.execute(sql`INSERT INTO time_off_requests(id,tenant_id,branch_id,user_id,starts_at,ends_at,
    status,requested_by,decided_by,decided_at,reason,decision_reason)
    VALUES (${uuid()},${f.tenant},${branch},${f.p},${new Date(at(600))},${new Date(at(660))},
      ${status},${f.p},${['approved', 'rejected'].includes(status) ? f.q : null},
      ${['approved', 'rejected'].includes(status) ? new Date() : null},'private request',
      ${status === 'rejected' ? 'private decision' : null})`);
const input = async (tx: Tx, f: Fixture, extra = {}) => ({
  ...(await loadAvailabilityInput(tx, {
    branchId: f.branch,
    serviceId: f.service,
    date,
    ...extra,
  })),
  now: at(0),
});
class Rollback extends Error {}
async function scenario(run: (tx: Tx, f: Fixture) => Promise<void>, settings = true) {
  const tenant = await createTestTenant();
  await expect(
    withTenant(tenant, async (tx) => {
      const f = await fixture(tx, tenant, settings);
      await run(tx, f);
      throw new Rollback();
    }),
  ).rejects.toBeInstanceOf(Rollback);
}

it('keeps false and missing settings inputs identical, without shift keys', () =>
  scenario(async (tx, f) => {
    const absent = await input(tx, f);
    await tx.execute(sql`INSERT INTO branch_booking_settings(tenant_id,branch_id,use_shifts)
      VALUES (${f.tenant},${f.branch},false)`);
    const disabled = await input(tx, f);
    expect(disabled).toEqual(absent);
    for (const loaded of [disabled, absent])
      for (const key of ['useShifts', 'shifts', 'timeOff', 'weeklySchedule'])
        expect(loaded).not.toHaveProperty(key);
    expect(computeAvailableSlots(disabled)).toEqual(computeAvailableSlots(absent));
    await openingHours(tx, f.tenant, f.branch);
    const open = await input(tx, f);
    for (const key of ['useShifts', 'shifts', 'timeOff', 'weeklySchedule'])
      expect(open).not.toHaveProperty(key);
    expect(computeAvailableSlots(open).length).toBeGreaterThan(0);
  }, false));
it('fits treatment and cleanup inside 09:00–12:00, including the exact 11:15 boundary', () =>
  scenario(async (tx, f) => {
    await shift(tx, f);
    const loaded = await input(tx, f);
    expect(loaded.shifts).toEqual([
      { userId: f.p, branchId: f.branch, startMs: at(540), endMs: at(720) },
    ]);
    expect(computeAvailableSlots(loaded).map((s) => s.startsAt)).toEqual(
      [540, 570, 600, 630, 660].map(at),
    );
    expect(evaluateSlot(loaded, at(675))?.blockedUntil).toBe(at(720));
    expect(evaluateSlot(loaded, at(690))).toBeNull();
  }));
it.each(['approved', 'pending', 'rejected', 'cancelled'])(
  'subtracts only approved leave: %s',
  (status) =>
    scenario(async (tx, f) => {
      await shift(tx, f);
      const before = computeAvailableSlots(await input(tx, f));
      await leave(tx, f, status);
      const loaded = await input(tx, f);
      const slots = computeAvailableSlots(loaded);
      if (status === 'approved') {
        expect(loaded.timeOff).toEqual([{ userId: f.p, status, startMs: at(600), endMs: at(660) }]);
        expect(slots.map((s) => s.startsAt)).toEqual([at(540), at(660)]);
        expect(slots.every((s) => s.blockedUntil <= at(600) || s.startsAt >= at(660))).toBe(true);
      } else {
        expect(loaded.timeOff).toEqual([]);
        expect(slots).toEqual(before);
      }
      expect(JSON.stringify(loaded)).not.toContain('private');
    }),
);
it('subtracts approved leave requested at another branch', () =>
  scenario(async (tx, f) => {
    await shift(tx, f);
    await leave(tx, f, 'approved', f.other);
    expect(computeAvailableSlots(await input(tx, f)).map((s) => s.startsAt)).toEqual([
      at(540),
      at(660),
    ]);
  }));
it('does not use a shift from another branch', () =>
  scenario(async (tx, f) => {
    await shift(tx, f, f.other);
    const loaded = await input(tx, f);
    expect(loaded.shifts).toHaveLength(1);
    expect(loaded.shifts?.every((s) => s.branchId === f.other)).toBe(true);
    expect(computeAvailableSlots(loaded)).toEqual([]);
  }));
it('normalizes uppercase branch ids before calculating presence', () =>
  scenario(async (tx, f) => {
    await shift(tx, f);
    const lower = await input(tx, f);
    const upper = await input(tx, f, { branchId: f.branch.toUpperCase() });
    expect(upper.branchId).toBe(f.branch);
    expect(computeAvailableSlots(upper)).toEqual(computeAvailableSlots(lower));
  }));
it('returns no slots without shifts and does not substitute Q for preferred P', () =>
  scenario(async (tx, f) => {
    expect(computeAvailableSlots(await input(tx, f))).toEqual([]);
    await shift(tx, f, f.branch, f.q);
    expect(computeAvailableSlots(await input(tx, f)).length).toBeGreaterThan(0);
    expect(computeAvailableSlots(await input(tx, f, { preferredPerformerId: f.p }))).toEqual([]);
  }));
it.each(['no performers', 'no resources'])(
  'keeps the empty input free of shift keys: %s',
  (reason) =>
    scenario(async (tx, f) => {
      if (reason === 'no performers') await tx.execute(sql`DELETE FROM staff_skills`);
      else await tx.execute(sql`UPDATE services SET resource_kind='room' WHERE id=${f.service}`);
      const loaded = await input(tx, f);
      expect(loaded.performers).toEqual([]);
      for (const key of ['useShifts', 'shifts', 'timeOff', 'weeklySchedule'])
        expect(loaded).not.toHaveProperty(key);
      expect(computeAvailableSlots(loaded)).toEqual([]);
    }),
);
it('isolates other tenants shifts and leave under spa_app RLS', async () => {
  const a = await createTestTenant();
  const b = await createTestTenant();
  const own = await withTenant(a, (tx) => fixture(tx, a));
  await withTenant(b, async (tx) => {
    const foreign = await fixture(tx, b);
    await shift(tx, foreign);
    await leave(tx, foreign);
  });
  await withTenant(a, async (tx) => {
    expect(
      (await tx.execute<{ role: string }>(sql`SELECT current_user AS role`)).rows[0]!.role,
    ).toBe('spa_app');
    const loaded = await input(tx, own);
    expect(loaded.shifts).toEqual([]);
    expect(loaded.timeOff).toEqual([]);
    expect(computeAvailableSlots(loaded)).toEqual([]);
    // Query without performer predicates proves the rows themselves are hidden by RLS.
    expect((await tx.execute(sql`SELECT id FROM shifts`)).rows).toEqual([]);
    expect((await tx.execute(sql`SELECT id FROM time_off_requests`)).rows).toEqual([]);
  });
});
