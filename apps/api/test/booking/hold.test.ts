import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { HoldService } from '../../src/modules/booking/hold.service.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';

afterAll(closeDatabase);
const service = new HoldService();
const tokenDigest = () => createHash('sha256').update(randomBytes(32)).digest();
async function fixture(tx: Tx, tenantId: string) {
  const startsAt = (
    await tx.execute<{ startsAt: number }>(sql`SELECT (extract(epoch FROM
    (date_trunc('day', clock_timestamp()) + interval '2 days' + interval '12 hours')) * 1000)::float8 AS "startsAt"`)
  ).rows[0]!.startsAt;
  const [branchId, serviceId, userId, resourceId, customerId, roleId, linkId] = Array.from(
    { length: 7 },
    () => uuidv7(),
  ) as [string, string, string, string, string, string, string];
  await tx.execute(
    sql`INSERT INTO branches (id, tenant_id, name) VALUES (${branchId}, ${tenantId}, 'Hold')`,
  );
  await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
    VALUES (${userId}, ${tenantId}, 'Hold', ${userId + '@test.vn'}, 'active')`);
  await tx.execute(
    sql`INSERT INTO roles (id, tenant_id, name) VALUES (${roleId}, ${tenantId}, 'Hold')`,
  );
  await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
    VALUES (${uuidv7()}, ${tenantId}, ${userId}, ${roleId}, NULL)`);
  await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes, resource_kind)
    VALUES (${serviceId}, ${tenantId}, 'Hold', 30, 15, 'room')`);
  await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
    VALUES (${tenantId}, ${branchId}, ${serviceId})`);
  await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
    VALUES (${tenantId}, ${branchId}, ${userId})`);
  await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
    VALUES (${tenantId}, ${branchId}, ${userId}, ${serviceId})`);
  await tx.execute(sql`INSERT INTO resources (id, tenant_id, branch_id, name, kind)
    VALUES (${resourceId}, ${tenantId}, ${branchId}, 'Room', 'room')`);
  await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
    VALUES (${customerId}, ${tenantId}, ${branchId}, 'manual')`);
  const accountId = uuidv7();
  const conversationId = uuidv7();
  await tx.execute(sql`INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,created_by)
    VALUES (${accountId},${tenantId},${branchId},'zalo_personal',${userId})`);
  await tx.execute(sql`INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,
    customer_id,status,status_at,last_message_at) VALUES (${conversationId},${tenantId},${accountId},${branchId},
    'user',${customerId},${customerId},'new',now(),now())`);
  await tx.execute(sql`INSERT INTO booking_links (id, tenant_id, customer_id, branch_id, conversation_id,
    purpose, token_digest, expires_at, created_by)
    VALUES (${linkId}, ${tenantId}, ${customerId}, ${branchId}, ${conversationId}, 'booking', ${tokenDigest()},
      now() + interval '1 day', ${userId})`);
  await tx.execute(sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, min_lead_minutes, max_advance_days)
    VALUES (${tenantId}, ${branchId}, 0, 90)`);
  await tx.execute(sql`INSERT INTO branch_opening_hours (tenant_id, branch_id, weekday, opens_at, closes_at)
    SELECT ${tenantId}, ${branchId}, n, '00:00'::time, '23:59'::time FROM generate_series(1,7) n`);
  return { tenantId, branchId, serviceId, userId, resourceId, customerId, linkId, startsAt };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const hold = (f: Fixture, ownerId = f.linkId) =>
  service.createHold(f.tenantId, {
    ownerId,
    branchId: f.branchId,
    serviceId: f.serviceId,
    startsAt: f.startsAt,
    performerUserId: f.userId,
  });

it('replaces a booking hold for its owner and release is idempotent', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => fixture(tx, tenantId));
  const first = await hold(f);
  const second = await hold(f);
  await withTenant(tenantId, async (tx) => {
    expect(second.id).not.toBe(first.id);
    expect(
      (
        await tx.execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM appointment_holds
      WHERE booking_link_id = ${f.linkId} AND released_at IS NULL`)
      ).rows[0]!.count,
    ).toBe(1);
  });
  await service.releaseHold(tenantId, f.linkId);
  await service.releaseHold(tenantId, f.linkId);
});

it('chooses an eligible performer rather than the first unqualified performer', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, async (tx) => {
    const base = await fixture(tx, tenantId);
    const unqualified = uuidv7();
    await tx.execute(sql`INSERT INTO users (id,tenant_id,full_name,email,status)
      VALUES (${unqualified},${tenantId},'Unqualified',${unqualified + '@test.vn'},'active')`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id,branch_id,user_id)
      VALUES (${tenantId},${base.branchId},${unqualified})`);
    await tx.execute(
      sql`UPDATE branch_performers SET is_doctor=true WHERE branch_id=${base.branchId} AND user_id=${base.userId}`,
    );
    await tx.execute(sql`UPDATE services SET requires_doctor=true WHERE id=${base.serviceId}`);
    return { ...base, unqualified };
  });
  const created = await service.createHold(tenantId, {
    ownerId: f.linkId,
    branchId: f.branchId,
    serviceId: f.serviceId,
    startsAt: f.startsAt,
  });
  expect(created.performerUserId).toBe(f.userId);
});

it('normalizes uppercase performer UUIDs when checking the selected performer', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => fixture(tx, tenantId));
  const created = await service.createHold(tenantId, {
    ownerId: f.linkId,
    branchId: f.branchId,
    serviceId: f.serviceId,
    startsAt: f.startsAt,
    performerUserId: f.userId.toUpperCase(),
  });
  expect(created.performerUserId).toBe(f.userId.toLowerCase());
});

it('rejects conversion when the requested service duration exceeds the held frame', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, async (tx) => {
    const base = await fixture(tx, tenantId);
    const longServiceId = uuidv7();
    await tx.execute(sql`INSERT INTO services (id,tenant_id,name,duration_minutes,cleanup_minutes,resource_kind)
      VALUES (${longServiceId},${tenantId},'Long',120,0,'room')`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id,branch_id,service_id)
      VALUES (${tenantId},${base.branchId},${longServiceId})`);
    await tx.execute(sql`INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id)
      VALUES (${tenantId},${base.branchId},${base.userId},${longServiceId})`);
    return { ...base, longServiceId };
  });
  await hold(f);
  await expect(
    service.convertHoldToAppointment(tenantId, {
      ownerId: f.linkId,
      customerId: f.customerId,
      serviceId: f.longServiceId,
      source: 'booking_link',
      bookingLinkId: f.linkId,
      consentTextVersion: 'v1',
    }),
  ).rejects.toMatchObject({ status: 409, code: 'HOLD_SERVICE_MISMATCH' });
  await withTenant(tenantId, async (tx) => {
    expect((await tx.execute(sql`SELECT 1 FROM appointments`)).rowCount).toBe(0);
  });
});

it('returns the same appointment for concurrent conversions with one idempotency key', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => fixture(tx, tenantId));
  await hold(f);
  const params = {
    ownerId: f.linkId,
    customerId: f.customerId,
    serviceId: f.serviceId,
    source: 'booking_link' as const,
    bookingLinkId: f.linkId,
    consentTextVersion: 'v1',
    idempotencyKey: 'same-key-0001',
  };
  const results = await Promise.all([
    service.convertHoldToAppointment(tenantId, params),
    service.convertHoldToAppointment(tenantId, params),
  ]);
  expect(results[0]!.id).toBe(results[1]!.id);
});

it('replaces a proposal hold when the suggested time changes', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, async (tx) => {
    const base = await fixture(tx, tenantId);
    const appointmentId = uuidv7();
    await tx.execute(sql`INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,
      performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by,
      proposed_starts_at,proposed_ends_at,proposed_expires_at)
      VALUES (${appointmentId},${tenantId},${base.customerId},${base.branchId},${base.serviceId},
      ${base.userId},${base.resourceId},to_timestamp(${base.startsAt}/1000.0),
      to_timestamp(${base.startsAt}/1000.0)+interval '30 minutes',
      to_timestamp(${base.startsAt}/1000.0)+interval '45 minutes','proposed','staff',${base.userId},
      to_timestamp(${base.startsAt}/1000.0),to_timestamp(${base.startsAt}/1000.0)+interval '30 minutes',
      to_timestamp(${base.startsAt}/1000.0)+interval '24 hours')`);
    return { ...base, appointmentId };
  });
  await service.holdProposal(tenantId, {
    appointmentId: f.appointmentId,
    ownerId: f.linkId,
    branchId: f.branchId,
    serviceId: f.serviceId,
    startsAt: f.startsAt,
    performerUserId: f.userId,
  });
  const moved = await service.holdProposal(tenantId, {
    appointmentId: f.appointmentId,
    ownerId: f.linkId,
    branchId: f.branchId,
    serviceId: f.serviceId,
    startsAt: f.startsAt + 30 * 60_000,
    performerUserId: f.userId,
  });
  expect(moved.startsAt).toBe(f.startsAt + 30 * 60_000);
  await withTenant(tenantId, async (tx) => {
    expect(
      (
        await tx.execute(sql`SELECT id FROM appointment_holds
      WHERE appointment_id=${f.appointmentId} AND released_at IS NULL`)
      ).rows,
    ).toHaveLength(1);
  });
});

it('expired holds do not reserve a frame and conversion fails without appointment history', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => fixture(tx, tenantId));
  const created = await hold(f);
  await asOwnerTenant(tenantId, (client) =>
    client.query(
      `UPDATE appointment_holds SET created_at = now() - interval '2 minutes',
        expires_at = now() - interval '1 second' WHERE id = $1`,
      [created.id],
    ),
  );
  await expect(
    service.convertHoldToAppointment(tenantId, {
      ownerId: f.linkId,
      customerId: f.customerId,
      serviceId: f.serviceId,
      source: 'booking_link',
      bookingLinkId: f.linkId,
      consentTextVersion: 'v1',
    }),
  ).rejects.toMatchObject({ code: 'HOLD_EXPIRED' });
  await withTenant(tenantId, async (tx) => {
    expect(
      (await tx.execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM appointments`))
        .rows[0]!.count,
    ).toBe(0);
    expect(
      (
        await tx.execute<{ count: number }>(
          sql`SELECT count(*)::int AS count FROM appointment_status_history`,
        )
      ).rows[0]!.count,
    ).toBe(0);
  });
});

it('converts a live hold atomically with customer history and returns idempotent result', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => fixture(tx, tenantId));
  const created = await hold(f);
  const params = {
    ownerId: f.linkId,
    customerId: f.customerId,
    serviceId: f.serviceId,
    source: 'booking_link' as const,
    bookingLinkId: f.linkId,
    consentTextVersion: 'v1',
    idempotencyKey: 'hold-key-0001',
  };
  const appointment = await service.convertHoldToAppointment(tenantId, params);
  expect(appointment.status).toBe('pending');
  await withTenant(tenantId, async (tx) => {
    expect(
      (
        await tx.execute<{ fromStatus: string | null; toStatus: string; actorKind: string }>(sql`
      SELECT from_status AS "fromStatus", to_status AS "toStatus", actor_kind AS "actorKind"
      FROM appointment_status_history WHERE appointment_id = ${appointment.id}`)
      ).rows,
    ).toEqual([{ fromStatus: null, toStatus: 'pending', actorKind: 'customer' }]);
    expect(
      (await tx.execute(sql`SELECT 1 FROM appointment_holds WHERE id = ${created.id}`)).rowCount,
    ).toBe(0);
  });
  expect((await service.convertHoldToAppointment(tenantId, params)).id).toBe(appointment.id);
});
