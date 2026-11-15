import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { computeAvailableSlots, localDateTimeToUtcMs } from '@spamkt/shared';
import { loadAvailabilityInput } from '../../src/modules/booking/availability.repository.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const date = '2030-02-01';
const at = (minutes: number) => localDateTimeToUtcMs(date, minutes, 'Asia/Ho_Chi_Minh');
async function fixture(tx: Tx, tenantId: string) {
  const [branchId, otherBranch, serviceId, userId, resourceId, customerId, roleId] = Array.from(
    { length: 7 },
    () => uuidv7(),
  ) as [string, string, string, string, string, string, string];
  await tx.execute(sql`INSERT INTO branches (id, tenant_id, name) VALUES
    (${branchId}, ${tenantId}, 'Availability'), (${otherBranch}, ${tenantId}, 'Other')`);
  await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
    VALUES (${userId}, ${tenantId}, 'Availability', ${userId + '@test.vn'}, 'active')`);
  await tx.execute(
    sql`INSERT INTO roles (id, tenant_id, name) VALUES (${roleId}, ${tenantId}, 'Availability')`,
  );
  await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
    VALUES (${uuidv7()}, ${tenantId}, ${userId}, ${roleId}, NULL)`);
  await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes, resource_kind)
    VALUES (${serviceId}, ${tenantId}, 'Availability', 30, 15, 'room')`);
  await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
    VALUES (${tenantId}, ${branchId}, ${serviceId}), (${tenantId}, ${otherBranch}, ${serviceId})`);
  await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
    VALUES (${tenantId}, ${branchId}, ${userId}), (${tenantId}, ${otherBranch}, ${userId})`);
  await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
    VALUES (${tenantId}, ${branchId}, ${userId}, ${serviceId})`);
  await tx.execute(sql`INSERT INTO resources (id, tenant_id, branch_id, name, kind)
    VALUES (${resourceId}, ${tenantId}, ${branchId}, 'Room', 'room')`);
  await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
    VALUES (${customerId}, ${tenantId}, ${branchId}, 'manual')`);
  await tx.execute(sql`INSERT INTO branch_booking_settings
    (tenant_id, branch_id, min_lead_minutes, max_advance_days, slot_step_minutes)
    VALUES (${tenantId}, ${branchId}, 0, 90, 15)`);
  await tx.execute(sql`INSERT INTO branch_opening_hours (tenant_id, branch_id, weekday, opens_at, closes_at)
    SELECT ${tenantId}, ${branchId}, n, '00:00'::time, '23:59'::time FROM generate_series(1,7) n`);
  return { tenantId, branchId, otherBranch, serviceId, userId, resourceId, customerId, roleId };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function appointment(
  tx: Tx,
  f: Fixture,
  status = 'pending',
  branch = f.branchId,
  start = at(600),
  end = at(630),
  until = at(645),
) {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
    performer_user_id, resource_id, starts_at, ends_at, blocked_until, status, source, created_by,
    proposed_starts_at, proposed_ends_at, proposed_expires_at)
    VALUES (${id}, ${f.tenantId}, ${f.customerId}, ${branch}, ${f.serviceId}, ${f.userId},
      ${branch === f.branchId ? f.resourceId : null}, to_timestamp(${start}/1000.0),
      to_timestamp(${end}/1000.0), to_timestamp(${until}/1000.0), ${status}, 'staff', ${f.userId},
      ${status === 'proposed' ? new Date(start) : null},
      ${status === 'proposed' ? new Date(end) : null}, ${status === 'proposed' ? new Date() : null})`);
  return id;
}
async function hold(tx: Tx, f: Fixture) {
  const appointmentId = await appointment(tx, f, 'proposed');
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO appointment_holds (id, tenant_id, kind, appointment_id,
    branch_id, performer_user_id, resource_id, starts_at, ends_at, blocked_until, expires_at)
    VALUES (${id}, ${f.tenantId}, 'proposal', ${appointmentId}, ${f.branchId}, ${f.userId},
      ${f.resourceId}, to_timestamp(${at(600)}/1000.0), to_timestamp(${at(630)}/1000.0),
      to_timestamp(${at(645)}/1000.0), now() + interval '1 hour')`);
  return id;
}
class Rollback extends Error {}
async function scenario(fn: (tx: Tx, f: Fixture) => Promise<void>) {
  const tid = await createTestTenant();
  await expect(
    withTenant(tid, async (tx) => {
      const f = await fixture(tx, tid);
      expect(
        (await tx.execute<{ role: string }>(sql`SELECT current_user AS role`)).rows[0]!.role,
      ).toBe('spa_app');
      await fn(tx, f);
      throw new Rollback();
    }),
  ).rejects.toBeInstanceOf(Rollback);
}
const input = (tx: Tx, f: Fixture) =>
  loadAvailabilityInput(tx, { branchId: f.branchId, serviceId: f.serviceId, date });
const slots = async (tx: Tx, f: Fixture) =>
  computeAvailableSlots({ ...(await input(tx, f)), now: at(0) });
const hasTen = async (tx: Tx, f: Fixture) =>
  (await slots(tx, f)).some((s) => s.startsAt === at(600));

it.each(['pending', 'confirmed', 'checked_in', 'in_progress'])('%s blocks its frame', (status) =>
  scenario(async (tx, f) => {
    expect(await hasTen(tx, f)).toBe(true);
    const id = await appointment(tx, f, status);
    expect(await hasTen(tx, f)).toBe(false);
    const loaded = await input(tx, f);
    expect(
      computeAvailableSlots({ ...loaded, now: at(0), excludeAppointmentId: id }).some(
        (s) => s.startsAt === at(600),
      ),
    ).toBe(true);
  }),
);
it.each(['rejected', 'cancelled', 'no_show', 'completed', 'proposed'])(
  '%s releases its old frame',
  (status) =>
    scenario(async (tx, f) => {
      await appointment(tx, f, status);
      expect(await hasTen(tx, f)).toBe(true);
    }),
);
it('cleanup blocks before the next appointment, with exclusive touching boundaries', () =>
  scenario(async (tx, f) => {
    await appointment(tx, f, 'pending', f.branchId, at(645), at(675), at(690));
    const starts = (await slots(tx, f)).map((s) => s.startsAt);
    expect(starts).toContain(at(600));
    expect(starts).not.toContain(at(615));
    expect(starts).toContain(at(690));
  }));
it('holds block only before expiry and while unreleased', () =>
  scenario(async (tx, f) => {
    const id = await hold(tx, f);
    const loaded = await input(tx, f);
    expect(loaded.holds).toHaveLength(1);
    const expiresAt = loaded.holds[0]!.expiresAt;
    // Evaluate hold expiry using the exact DB timestamp, without sleeping or a Node clock.
    const canStart = (now: number) =>
      computeAvailableSlots({ ...loaded, now, maxAdvanceDays: 10000 }).some(
        (s) => s.startsAt === at(600),
      );
    expect(canStart(expiresAt - 1)).toBe(false);
    expect(canStart(expiresAt)).toBe(true);
    await tx.execute(sql`UPDATE appointment_holds SET released_at = now() WHERE id = ${id}`);
    expect(await hasTen(tx, f)).toBe(true);
  }));
it('a performer is busy across branches of the tenant', () =>
  scenario(async (tx, f) => {
    await appointment(tx, f, 'confirmed', f.otherBranch);
    expect(await hasTen(tx, f)).toBe(false);
  }));
it.each([
  'performer inactive',
  'user disabled',
  'role removed',
  'role other branch',
  'skill missing',
  'resource archived',
])('excludes %s', (reason) =>
  scenario(async (tx, f) => {
    expect(await hasTen(tx, f)).toBe(true);
    if (reason === 'performer inactive')
      await tx.execute(
        sql`UPDATE branch_performers SET status = 'inactive' WHERE branch_id = ${f.branchId}`,
      );
    if (reason === 'user disabled')
      await tx.execute(
        sql`UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = ${f.userId}`,
      );
    if (reason === 'role removed' || reason === 'role other branch') {
      await tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id = ${f.userId}`);
      if (reason === 'role other branch')
        await tx.execute(sql`INSERT INTO user_branch_roles
        (id, tenant_id, user_id, role_id, branch_id) VALUES (${uuidv7()}, ${f.tenantId}, ${f.userId}, ${f.roleId}, ${f.otherBranch})`);
    }
    if (reason === 'skill missing')
      await tx.execute(sql`DELETE FROM staff_skills WHERE user_id = ${f.userId}`);
    if (reason === 'resource archived')
      await tx.execute(
        sql`UPDATE resources SET status = 'archived', archived_at = now() WHERE id = ${f.resourceId}`,
      );
    expect(await slots(tx, f)).toEqual([]);
  }),
);
it('uses branch overrides and filters doctors and the preferred performer', () =>
  scenario(async (tx, f) => {
    await tx.execute(
      sql`UPDATE branch_services SET duration_minutes = 45, cleanup_minutes = 30 WHERE branch_id = ${f.branchId}`,
    );
    const loaded = await input(tx, f);
    expect(loaded.service).toMatchObject({ durationMinutes: 45, cleanupMinutes: 30 });
    expect(
      computeAvailableSlots({ ...loaded, now: at(0), preferredPerformerId: uuidv7() }),
    ).toEqual([]);
    // Removing skills allows the service doctor flag to change under its qualification trigger.
    await tx.execute(sql`DELETE FROM staff_skills WHERE user_id = ${f.userId}`);
    await tx.execute(sql`UPDATE services SET requires_doctor = true WHERE id = ${f.serviceId}`);
    expect((await input(tx, f)).performers).toEqual([]);
    await tx.execute(
      sql`UPDATE branch_performers SET is_doctor = true WHERE user_id = ${f.userId}`,
    );
    await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
    VALUES (${f.tenantId}, ${f.branchId}, ${f.userId}, ${f.serviceId})`);
    expect((await input(tx, f)).performers).toEqual([{ userId: f.userId, isDoctor: true }]);
  }));
it('closed dates return no slots', () =>
  scenario(async (tx, f) => {
    await tx.execute(sql`INSERT INTO branch_closures (id, tenant_id, branch_id, closed_on)
    VALUES (${uuidv7()}, ${f.tenantId}, ${f.branchId}, ${date}::date)`);
    expect(await slots(tx, f)).toEqual([]);
  }));
it('loads occupancy across the UTC month boundary and previous local date', () =>
  scenario(async (tx, f) => {
    await appointment(tx, f, 'pending', f.branchId, at(0) - 1800000, at(0), at(30));
    await appointment(tx, f, 'confirmed', f.otherBranch, at(420), at(450), at(465));
    const starts = (await slots(tx, f)).map((s) => s.startsAt);
    expect(new Date(at(0)).toISOString()).toContain('2030-01-31');
    expect(new Date(at(420)).toISOString()).toContain('2030-02-01');
    expect(starts).not.toContain(at(0));
    expect(starts).not.toContain(at(420));
    expect(starts).toContain(at(465));
  }));
it('reports missing branches and disabled services with domain errors', () =>
  scenario(async (tx, f) => {
    await expect(
      loadAvailabilityInput(tx, { branchId: uuidv7(), serviceId: f.serviceId, date }),
    ).rejects.toMatchObject({ status: 404 });
    await tx.execute(
      sql`UPDATE branch_services SET enabled = false WHERE branch_id = ${f.branchId}`,
    );
    await expect(input(tx, f)).rejects.toMatchObject({ code: 'SERVICE_NOT_FOUND' });
  }));

it('normalizes uppercase and padded preferred performer UUIDs', () =>
  scenario(async (tx, f) => {
    const loaded = await loadAvailabilityInput(tx, {
      branchId: f.branchId,
      serviceId: f.serviceId,
      date,
      preferredPerformerId: ` ${f.userId.toUpperCase()} `,
    });
    expect(loaded.preferredPerformerId).toBe(f.userId);
    expect(computeAvailableSlots({ ...loaded, now: at(0) })[0]!.freePerformerIds).toEqual([
      f.userId,
    ]);
  }));
it('normalizes uppercase excluded appointment UUIDs and frees their frames', () =>
  scenario(async (tx, f) => {
    const id = await appointment(tx, f);
    expect(await hasTen(tx, f)).toBe(false);
    const loaded = await loadAvailabilityInput(tx, {
      branchId: f.branchId,
      serviceId: f.serviceId,
      date,
      excludeAppointmentId: ` ${id.toUpperCase()} `,
    });
    expect(loaded.excludeAppointmentId).toBe(id);
    expect(
      computeAvailableSlots({ ...loaded, now: at(0) }).some((s) => s.startsAt === at(600)),
    ).toBe(true);
  }));
it('excludes only the proposal hold belonging to the excluded appointment', () =>
  scenario(async (tx, f) => {
    const holdId = await hold(tx, f);
    const row = (
      await tx.execute<{ appointmentId: string }>(sql`SELECT
      appointment_id::text AS "appointmentId" FROM appointment_holds WHERE id = ${holdId}`)
    ).rows[0]!;
    // Holds expire relative to the DB clock, while the fixture slots use a fixed future day.
    const hasProposedSlot = (loaded: Awaited<ReturnType<typeof input>>) =>
      computeAvailableSlots({ ...loaded, maxAdvanceDays: 10000 }).some(
        (s) => s.startsAt === at(600),
      );
    expect(hasProposedSlot(await input(tx, f))).toBe(false);
    const params = {
      branchId: f.branchId,
      serviceId: f.serviceId,
      date,
      excludeAppointmentId: ` ${row.appointmentId.toUpperCase()} `,
    };
    const loaded = await loadAvailabilityInput(tx, params);
    expect(loaded.holds).toEqual([]);
    expect(hasProposedSlot(loaded)).toBe(true);
    await hold(tx, f);
    const other = await loadAvailabilityInput(tx, params);
    expect(other.holds).toHaveLength(1);
    expect(hasProposedSlot(other)).toBe(false);
  }));
it.each(['2030-02-30', '2030-13-01', '2030-2-01', 'invalid'])(
  'rejects invalid calendar date %s before SQL without aborting the transaction',
  (date) =>
    scenario(async (tx, f) => {
      await expect(
        loadAvailabilityInput(tx, {
          branchId: f.branchId,
          serviceId: f.serviceId,
          date,
        }),
      ).rejects.toMatchObject({ status: 422, code: 'BAD_REQUEST' });
      expect((await tx.execute<{ n: number }>(sql`SELECT 1::int AS n`)).rows[0]!.n).toBe(1);
    }),
);
