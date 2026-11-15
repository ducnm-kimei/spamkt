import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { computeAvailableSlots, localDateTimeToUtcMs } from '@spamkt/shared';
import { loadAvailabilityInput } from '../../src/modules/booking/availability.repository.js';
import { AvailabilityService } from '../../src/modules/booking/availability.service.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const service = new AvailabilityService();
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
const input = (tx: Tx, f: Fixture) =>
  loadAvailabilityInput(tx, { branchId: f.branchId, serviceId: f.serviceId, date });

it('tenant B appointments and holds cannot affect or appear in tenant A', async () => {
  const ta = await createTestTenant();
  const tb = await createTestTenant();
  const a = await withTenant(ta, (tx) => fixture(tx, ta));
  const baseline = await withTenant(ta, (tx) => input(tx, a));
  const b = await withTenant(tb, async (tx) => {
    const f = await fixture(tx, tb);
    await appointment(tx, f);
    await hold(tx, f);
    return f;
  });
  const counts = (tenantId: string) =>
    withTenant(
      tenantId,
      async (tx) =>
        (
          await tx.execute<{ appointments: number; holds: number }>(sql`SELECT
      (SELECT count(*)::int FROM appointments WHERE tenant_id = ${tb}::uuid) AS appointments,
      (SELECT count(*)::int FROM appointment_holds WHERE tenant_id = ${tb}::uuid) AS holds`)
        ).rows[0]!,
    );
  expect(await counts(tb)).toEqual({ appointments: 2, holds: 1 });
  expect(await counts(ta)).toEqual({ appointments: 0, holds: 0 });
  const loaded = await withTenant(ta, (tx) => input(tx, a));
  expect(loaded.appointments).toEqual([]);
  expect(loaded.holds).toEqual([]);
  expect(computeAvailableSlots({ ...loaded, now: at(0) })).toEqual(
    computeAvailableSlots({ ...baseline, now: at(0) }),
  );
  await expect(
    service.getAvailableSlots(ta, { branchId: b.branchId, serviceId: b.serviceId, date }),
  ).rejects.toMatchObject({ status: 404 });
});
it('rejects a missing tenant context rather than returning empty availability', async () => {
  await expect(
    service.getAvailableSlots('', { branchId: uuidv7(), serviceId: uuidv7(), date }),
  ).rejects.toMatchObject({ code: 'TENANT_ID_INVALID' });
  const tid = await createTestTenant();
  await expect(
    withTenant(tid, async (tx) => {
      const f = await fixture(tx, tid);
      await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
      return input(tx, f);
    }),
  ).rejects.toThrow();
});
