import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { AvailabilityService } from '../../src/modules/booking/availability.service.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const service = new AvailabilityService();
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

it('prints p95 getAvailableSlots with 50 resources, 30 performers and 500 appointments', async () => {
  const tid = await createTestTenant();
  const f = await withTenant(tid, async (tx) => {
    const f = await fixture(tx, tid);
    await tx.execute(sql`INSERT INTO resources (id, tenant_id, branch_id, name, kind)
      SELECT gen_random_uuid(), ${tid}, ${f.branchId}, 'Room ' || n, 'room' FROM generate_series(1,49) n`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      SELECT md5(${tid} || ':' || n)::uuid, ${tid}, 'Perf', n || '@perf.vn', 'active'
      FROM generate_series(1,29) n`);
    await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
      SELECT gen_random_uuid(), ${tid}, id, ${f.roleId}, ${f.branchId} FROM users WHERE id <> ${f.userId}`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      SELECT ${tid}, id_branch, id FROM users CROSS JOIN (SELECT ${f.branchId}::uuid AS id_branch) b
      WHERE id <> ${f.userId}`);
    await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
      SELECT ${tid}, ${f.branchId}, id, ${f.serviceId} FROM users WHERE id <> ${f.userId}`);
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, resource_id, starts_at, ends_at, blocked_until, status, source, created_by)
      SELECT gen_random_uuid(), ${tid}, ${f.customerId}, ${f.branchId}, ${f.serviceId},
      md5(${tid} || ':' || (1 + n % 29))::uuid, ${f.resourceId},
      day_start + n % 48 * interval '30 minutes',
      day_start + n % 48 * interval '30 minutes' + interval '30 minutes',
      day_start + n % 48 * interval '30 minutes' + interval '45 minutes', 'confirmed', 'staff', ${f.userId}
      FROM generate_series(1,500) n CROSS JOIN
      (SELECT date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh' + interval '1 day' AS day_start) d`);
    const counts = (
      await tx.execute<{ resources: number; performers: number; appointments: number }>(sql`SELECT
      (SELECT count(*)::int FROM resources) AS resources,
      (SELECT count(*)::int FROM branch_performers WHERE branch_id = ${f.branchId}) AS performers,
      (SELECT count(*)::int FROM appointments) AS appointments`)
    ).rows[0]!;
    expect(counts).toEqual({ resources: 50, performers: 30, appointments: 500 });
    const measuredDate = (
      await tx.execute<{ date: string }>(sql`SELECT
      to_char((clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '1 day', 'YYYY-MM-DD') AS date`)
    ).rows[0]!.date;
    return { ...f, date: measuredDate };
  });
  const params = { branchId: f.branchId, serviceId: f.serviceId, date: f.date };
  for (let i = 0; i < 3; i++) await service.getAvailableSlots(tid, params);
  const measurements: number[] = [];
  for (let i = 0; i < 30; i++) {
    const start = performance.now();
    const result = await service.getAvailableSlots(tid, params);
    measurements.push(performance.now() - start);
    expect(result.length).toBeGreaterThan(0);
  }
  const p95 = measurements.sort((a, b) => a - b)[Math.ceil(measurements.length * 0.95) - 1]!;
  console.info('availability getAvailableSlots p95 ms', p95, 'samples', measurements.length);
  expect(p95).toBeLessThan(300);
});

it('keeps p95 below 300 ms with shifts, 30 performers, 200 appointments and 30 approved leaves', async () => {
  const tid = await createTestTenant();
  const f = await withTenant(tid, async (tx) => {
    const f = await fixture(tx, tid);
    const date = (
      await tx.execute<{ date: string }>(sql`SELECT to_char(
      clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh' + interval '1 day','YYYY-MM-DD') AS date`)
    ).rows[0]!.date;
    await tx.execute(
      sql`UPDATE branch_booking_settings SET use_shifts=true WHERE branch_id=${f.branchId}`,
    );
    await tx.execute(sql`INSERT INTO resources(id,tenant_id,branch_id,name,kind)
      SELECT gen_random_uuid(),${tid},${f.branchId},'Room ' || n,'room' FROM generate_series(1,49) n`);
    await tx.execute(sql`INSERT INTO users(id,tenant_id,full_name,email,status)
      SELECT md5(${tid} || ':' || n)::uuid,${tid},'Perf',n || '@perf.vn','active' FROM generate_series(1,29) n`);
    await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
      SELECT gen_random_uuid(),${tid},id,${f.roleId},${f.branchId} FROM users WHERE id <> ${f.userId}`);
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      SELECT ${tid},${f.branchId},id FROM users WHERE id <> ${f.userId}`);
    await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
      SELECT ${tid},${f.branchId},id,${f.serviceId} FROM users WHERE id <> ${f.userId}`);
    await tx.execute(sql`INSERT INTO shifts(id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
      SELECT gen_random_uuid(),${tid},${f.branchId},p.user_id,${date}::date,
        (${date}::date + s.opens) AT TIME ZONE 'Asia/Ho_Chi_Minh',
        (${date}::date + s.closes) AT TIME ZONE 'Asia/Ho_Chi_Minh',${f.userId},1
      FROM branch_performers p CROSS JOIN (VALUES ('08:00'::time,'12:00'::time),('13:00'::time,'20:00'::time)) s(opens,closes)
      WHERE p.branch_id=${f.branchId}`);
    await tx.execute(sql`INSERT INTO time_off_requests(id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by,decided_by,decided_at)
      SELECT gen_random_uuid(),${tid},${f.branchId},user_id,
        (${date}::date + time '10:00') AT TIME ZONE 'Asia/Ho_Chi_Minh',
        (${date}::date + time '11:00') AT TIME ZONE 'Asia/Ho_Chi_Minh',
        'approved',user_id,${f.userId},now() FROM branch_performers WHERE branch_id=${f.branchId}`);
    await tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,
      performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by)
      SELECT gen_random_uuid(),${tid},${f.customerId},${f.branchId},${f.serviceId},
        md5(${tid} || ':' || (1 + n % 29))::uuid,${f.resourceId},
        base + n % 24 * interval '30 minutes',base + n % 24 * interval '30 minutes' + interval '30 minutes',
        base + n % 24 * interval '30 minutes' + interval '45 minutes','confirmed','staff',${f.userId}
      FROM generate_series(1,200) n CROSS JOIN
        (SELECT (${date}::date + time '08:00') AT TIME ZONE 'Asia/Ho_Chi_Minh' AS base) d`);
    const counts = (
      await tx.execute(sql`SELECT
      (SELECT count(*)::int FROM branch_performers WHERE branch_id=${f.branchId}) AS performers,
      (SELECT count(*)::int FROM shifts) AS shifts,
      (SELECT count(*)::int FROM time_off_requests) AS leave,
      (SELECT count(*)::int FROM appointments) AS appointments`)
    ).rows[0];
    expect(counts).toEqual({ performers: 30, shifts: 60, leave: 30, appointments: 200 });
    return { ...f, date };
  });
  const params = { branchId: f.branchId, serviceId: f.serviceId, date: f.date };
  for (let i = 0; i < 3; i++) await service.getAvailableSlots(tid, params);
  const measurements: number[] = [];
  for (let i = 0; i < 30; i++) {
    const start = performance.now();
    const slots = await service.getAvailableSlots(tid, params);
    measurements.push(performance.now() - start);
    expect(slots.length).toBeGreaterThan(0);
  }
  const p95 = measurements.sort((a, b) => a - b)[Math.ceil(measurements.length * 0.95) - 1]!;
  console.info('shift availability getAvailableSlots p95 ms', p95, 'samples', measurements.length);
  expect(p95).toBeLessThan(300);
});

it('keeps p95 below 300 ms with weekly schedules, exceptions, 200 appointments and 30 approved leaves', async () => {
  const tid = await createTestTenant();
  const f = await withTenant(tid, async (tx) => {
    const f = await fixture(tx, tid);
    const date = (
      await tx.execute<{ date: string }>(sql`SELECT to_char(
        clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh' + interval '1 day','YYYY-MM-DD') AS date`)
    ).rows[0]!.date;
    await tx.execute(
      sql`UPDATE branch_booking_settings SET use_shifts=true WHERE branch_id=${f.branchId}`,
    );
    await tx.execute(sql`INSERT INTO resources(id,tenant_id,branch_id,name,kind)
      SELECT gen_random_uuid(),${tid},${f.branchId},'Room ' || n,'room' FROM generate_series(1,49) n`);
    await tx.execute(sql`INSERT INTO users(id,tenant_id,full_name,email,status)
      SELECT md5(${tid} || ':' || n)::uuid,${tid},'Perf',n || '@perf.vn','active' FROM generate_series(1,29) n`);
    await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
      SELECT gen_random_uuid(),${tid},id,${f.roleId},${f.branchId} FROM users WHERE id <> ${f.userId}`);
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      SELECT ${tid},${f.branchId},id FROM users WHERE id <> ${f.userId}`);
    await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
      SELECT ${tid},${f.branchId},id,${f.serviceId} FROM users WHERE id <> ${f.userId}`);
    const template = uuidv7();
    await tx.execute(sql`INSERT INTO shift_templates(id,tenant_id,branch_id,name)
      VALUES (${template},${tid},${f.branchId},'Weekly split day')`);
    await tx.execute(sql`INSERT INTO shift_template_segments
      (id,tenant_id,template_id,branch_id,position,starts_local,ends_local) VALUES
      (${uuidv7()},${tid},${template},${f.branchId},1,'08:00','12:00'),
      (${uuidv7()},${tid},${template},${f.branchId},2,'13:00','20:00')`);
    await tx.execute(sql`INSERT INTO staff_weekly_schedules
      (id,tenant_id,branch_id,user_id,weekday,template_id)
      SELECT gen_random_uuid(),${tid},${f.branchId},p.user_id,n,${template}
      FROM branch_performers p CROSS JOIN generate_series(1,7) n
      WHERE p.branch_id=${f.branchId}`);
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      SELECT ${tid},${f.otherBranch},md5(${tid} || ':' || n)::uuid FROM generate_series(1,10) n`);
    await tx.execute(sql`INSERT INTO shifts
      (id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
      SELECT gen_random_uuid(),${tid},${f.otherBranch},md5(${tid} || ':' || n)::uuid,${date}::date,
        (${date}::date + time '08:00') AT TIME ZONE 'Asia/Ho_Chi_Minh',
        (${date}::date + time '20:00') AT TIME ZONE 'Asia/Ho_Chi_Minh',${f.userId},1
      FROM generate_series(1,10) n`);
    await tx.execute(sql`INSERT INTO time_off_requests
      (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by,decided_by,decided_at)
      SELECT gen_random_uuid(),${tid},${f.branchId},user_id,
        (${date}::date + time '10:00') AT TIME ZONE 'Asia/Ho_Chi_Minh',
        (${date}::date + time '11:00') AT TIME ZONE 'Asia/Ho_Chi_Minh',
        'approved',user_id,${f.userId},now() FROM branch_performers WHERE branch_id=${f.branchId}`);
    await tx.execute(sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,
        starts_at,ends_at,blocked_until,status,source,created_by)
      SELECT gen_random_uuid(),${tid},${f.customerId},${f.branchId},${f.serviceId},
        md5(${tid} || ':' || (1 + n % 29))::uuid,${f.resourceId},
        base + n % 24 * interval '30 minutes',base + n % 24 * interval '30 minutes' + interval '30 minutes',
        base + n % 24 * interval '30 minutes' + interval '45 minutes','confirmed','staff',${f.userId}
      FROM generate_series(1,200) n CROSS JOIN
        (SELECT (${date}::date + time '08:00') AT TIME ZONE 'Asia/Ho_Chi_Minh' AS base) d`);
    const counts = (
      await tx.execute(sql`SELECT
        (SELECT count(*)::int FROM branch_performers WHERE branch_id=${f.branchId}) AS performers,
        (SELECT count(*)::int FROM staff_weekly_schedules) AS weekly,
        (SELECT count(*)::int FROM shift_template_segments) AS segments,
        (SELECT count(*)::int FROM shifts WHERE branch_id=${f.otherBranch}) AS exceptions,
        (SELECT count(*)::int FROM time_off_requests WHERE status='approved') AS leave,
        (SELECT count(*)::int FROM appointments) AS appointments`)
    ).rows[0];
    expect(counts).toEqual({
      performers: 30,
      weekly: 210,
      segments: 2,
      exceptions: 10,
      leave: 30,
      appointments: 200,
    });
    return { ...f, date };
  });
  const params = { branchId: f.branchId, serviceId: f.serviceId, date: f.date };
  for (let i = 0; i < 3; i++) await service.getAvailableSlots(tid, params);
  const measurements: number[] = [];
  for (let i = 0; i < 30; i++) {
    const start = performance.now();
    const slots = await service.getAvailableSlots(tid, params);
    measurements.push(performance.now() - start);
    expect(slots.length).toBeGreaterThan(0);
  }
  const p95 = measurements.sort((a, b) => a - b)[Math.ceil(measurements.length * 0.95) - 1]!;
  console.info('weekly availability getAvailableSlots p95 ms', p95, 'samples', measurements.length);
  expect(p95).toBeLessThan(300);
});
