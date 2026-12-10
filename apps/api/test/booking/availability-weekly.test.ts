import { computeAvailableSlots, localDateTimeToUtcMs } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { loadAvailabilityInput } from '../../src/modules/booking/availability.repository.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const date = '2030-02-01'; // Friday.
const at = (minutes: number, day = date) => localDateTimeToUtcMs(day, minutes, 'Asia/Ho_Chi_Minh');
async function fixture(tx: Tx, tenant: string) {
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
    VALUES (${tenant},${branch},${service}),(${tenant},${other},${service})`);
  await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
    VALUES (${tenant},${branch},${p},${service}),(${tenant},${branch},${q},${service})`);
  await tx.execute(sql`INSERT INTO branch_booking_settings(tenant_id,branch_id,use_shifts,slot_step_minutes)
    VALUES (${tenant},${branch},true,30)`);
  await tx.execute(sql`INSERT INTO branch_opening_hours(tenant_id,branch_id,weekday,opens_at,closes_at)
    SELECT ${tenant},${branch},n,'08:00','20:00' FROM generate_series(1,7) n`);
  return { tenant, branch, other, service, p, q };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function template(
  tx: Tx,
  f: Fixture,
  branch: string,
  segments: [string, string][],
  status = 'active',
) {
  const id = uuid();
  await tx.execute(sql`INSERT INTO shift_templates(id,tenant_id,branch_id,name,status)
    VALUES (${id},${f.tenant},${branch},${'Weekly ' + id},${status})`);
  for (const [index, [starts, ends]] of segments.entries())
    await tx.execute(sql`INSERT INTO shift_template_segments
      (id,tenant_id,template_id,branch_id,position,starts_local,ends_local)
      VALUES (${uuid()},${f.tenant},${id},${branch},${index + 1},${starts}::time,${ends}::time)`);
  return id;
}
const weekly = (tx: Tx, f: Fixture, branch: string, user: string, templateId: string | null) =>
  tx.execute(sql`INSERT INTO staff_weekly_schedules(id,tenant_id,branch_id,user_id,weekday,template_id)
    SELECT gen_random_uuid(),${f.tenant},${branch},${user},n,${templateId}::uuid
    FROM generate_series(1,7) n`);
const input = async (tx: Tx, f: Fixture) => ({
  ...(await loadAvailabilityInput(tx, {
    branchId: f.branch,
    serviceId: f.service,
    date,
    preferredPerformerId: f.p,
  })),
  now: at(0),
});
class Rollback extends Error {}
async function scenario(run: (tx: Tx, f: Fixture) => Promise<void>) {
  const tenant = await createTestTenant();
  await expect(
    withTenant(tenant, async (tx) => {
      await run(tx, await fixture(tx, tenant));
      throw new Rollback();
    }),
  ).rejects.toBeInstanceOf(Rollback);
}
const grid = (from: number, to: number) =>
  Array.from({ length: (to - from) / 30 + 1 }, (_, index) => from + index * 30);
const fullDay = grid(480, 1140);
type Case = {
  name: string;
  segments?: [string, string][];
  schedule?: 'none' | 'null' | 'other';
  status?: 'archived';
  exception?: 'own' | 'other' | 'tomorrow';
  leave?: 'approved' | 'pending';
  expected: number[];
};
it.each<Case>([
  { name: 'uses a full-day weekly schedule without shifts', expected: fullDay },
  {
    name: 'keeps split segments and cleanup inside each segment',
    segments: [
      ['08:00', '12:00'],
      ['13:00', '17:00'],
    ],
    expected: [...grid(480, 660), ...grid(780, 960)],
  },
  {
    name: 'replaces weekly hours with a day exception',
    exception: 'own',
    expected: grid(540, 660),
  },
  {
    name: 'replaces weekly hours with an exception at another branch',
    exception: 'other',
    expected: [],
  },
  { name: 'ignores an exception on the following day', exception: 'tomorrow', expected: fullDay },
  { name: 'subtracts approved half-day leave', leave: 'approved', expected: grid(840, 1140) },
  { name: 'ignores pending half-day leave', leave: 'pending', expected: fullDay },
  { name: 'has no hours for a null template', schedule: 'null', expected: [] },
  { name: 'has no hours without weekly rows', schedule: 'none', expected: [] },
  { name: 'does not use weekly rows from another branch', schedule: 'other', expected: [] },
  {
    name: 'uses an archived template still referenced by the weekly schedule',
    status: 'archived',
    expected: fullDay,
  },
])('$name', (testCase) =>
  scenario(async (tx, f) => {
    if (testCase.schedule !== 'none') {
      const branch = testCase.schedule === 'other' ? f.other : f.branch;
      const id =
        testCase.schedule === 'null'
          ? null
          : await template(
              tx,
              f,
              branch,
              testCase.segments ?? [['08:00', '20:00']],
              testCase.status,
            );
      await weekly(tx, f, branch, f.p, id);
    }
    if (testCase.exception) {
      const day = testCase.exception === 'tomorrow' ? '2030-02-02' : date;
      const branch = testCase.exception === 'other' ? f.other : f.branch;
      await tx.execute(sql`INSERT INTO shifts
        (id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
        VALUES (${uuid()},${f.tenant},${branch},${f.p},${day}::date,
          ${new Date(at(540, day))},${new Date(at(720, day))},${f.p},1)`);
    }
    if (testCase.leave)
      await tx.execute(sql`INSERT INTO time_off_requests
        (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by,decided_by,decided_at)
        VALUES (${uuid()},${f.tenant},${f.other},${f.p},${new Date(at(480))},${new Date(at(840))},
          ${testCase.leave},${f.p},${testCase.leave === 'approved' ? f.q : null},
          ${testCase.leave === 'approved' ? new Date() : null})`);
    const loaded = await input(tx, f);
    expect(loaded.weeklySchedule).toBeDefined();
    expect(
      loaded.weeklySchedule?.every((row) => row.branchId === f.branch && row.weekday === 5),
    ).toBe(true);
    expect(computeAvailableSlots(loaded).map((slot) => slot.startsAt)).toEqual(
      testCase.expected.map((minutes) => at(minutes)),
    );
  }),
);

it('blocks a two-branch performer by an appointment at the other branch', () =>
  scenario(async (tx, f) => {
    for (const branch of [f.branch, f.other])
      await weekly(tx, f, branch, f.p, await template(tx, f, branch, [['08:00', '20:00']]));
    const customer = uuid();
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,primary_branch_id,source)
      VALUES (${customer},${f.tenant},${f.other},'manual')`);
    await tx.execute(sql`INSERT INTO appointments
      (id,tenant_id,branch_id,customer_id,service_id,performer_user_id,
        starts_at,ends_at,blocked_until,status,source,created_by)
      VALUES (${uuid()},${f.tenant},${f.other},${customer},${f.service},${f.p},
        ${new Date(at(600))},${new Date(at(630))},${new Date(at(645))},'confirmed','staff',${f.p})`);
    const starts = computeAvailableSlots(await input(tx, f)).map((slot) => slot.startsAt);
    expect(starts).toEqual(
      fullDay.filter((minutes) => ![570, 600, 630].includes(minutes)).map((minutes) => at(minutes)),
    );
    expect(starts).toContain(at(540));
    expect(starts).toContain(at(660));
  }));

it('ignores weekly rows when use_shifts is false', () =>
  scenario(async (tx, f) => {
    await tx.execute(
      sql`UPDATE branch_booking_settings SET use_shifts=false WHERE branch_id=${f.branch}`,
    );
    const before = computeAvailableSlots(await input(tx, f));
    expect(before.length).toBeGreaterThan(0);
    await weekly(tx, f, f.branch, f.p, await template(tx, f, f.branch, [['09:00', '12:00']]));
    const loaded = await input(tx, f);
    for (const key of ['useShifts', 'shifts', 'timeOff', 'weeklySchedule'])
      expect(loaded).not.toHaveProperty(key);
    expect(computeAvailableSlots(loaded)).toEqual(before);
  }));

it('isolates other tenants weekly schedules under spa_app RLS', async () => {
  const a = await createTestTenant();
  const b = await createTestTenant();
  const own = await withTenant(a, (tx) => fixture(tx, a));
  await withTenant(b, async (tx) => {
    const foreign = await fixture(tx, b);
    await weekly(
      tx,
      foreign,
      foreign.branch,
      foreign.p,
      await template(tx, foreign, foreign.branch, [['08:00', '20:00']]),
    );
  });
  await withTenant(a, async (tx) => {
    expect(
      (await tx.execute<{ role: string }>(sql`SELECT current_user AS role`)).rows[0]!.role,
    ).toBe('spa_app');
    const loaded = await input(tx, own);
    expect(loaded.weeklySchedule).toEqual([]);
    expect(computeAvailableSlots(loaded)).toEqual([]);
    expect((await tx.execute(sql`SELECT id FROM staff_weekly_schedules`)).rows).toEqual([]);
    expect((await tx.execute(sql`SELECT id FROM shift_template_segments`)).rows).toEqual([]);
  });
});
