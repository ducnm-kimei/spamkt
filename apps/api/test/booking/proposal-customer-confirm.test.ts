// S12-01b: a portal customer accepts a staff proposal through the shared confirm core
// (confirmProposalForCustomer), in one withTenant transaction. The link-token path
// (confirmProposal) keeps its own tests (public-booking-confirm-http).
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { confirmProposalForCustomer } from '../../src/modules/booking/appointment-proposal-confirm.repository.js';
import { HoldService } from '../../src/modules/booking/hold.service.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';

afterAll(closeDatabase);
const holds = new HoldService();
const audit = new AuditWriter();
const HOUR = 3_600_000;
const tokenDigest = () => createHash('sha256').update(randomBytes(32)).digest();

async function fixture(tx: Tx, tenantId: string) {
  const startsAt = (
    await tx.execute<{ startsAt: number }>(sql`SELECT (extract(epoch FROM
    (date_trunc('day', clock_timestamp()) + interval '2 days' + interval '12 hours')) * 1000)::float8 AS "startsAt"`)
  ).rows[0]!.startsAt;
  const [branchId, serviceId, userId, resourceId, customerId, otherCustomerId, roleId] = Array.from(
    { length: 7 },
    () => uuidv7(),
  ) as [string, string, string, string, string, string, string];
  await tx.execute(
    sql`INSERT INTO branches (id, tenant_id, name) VALUES (${branchId}, ${tenantId}, 'Confirm')`,
  );
  await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
    VALUES (${userId}, ${tenantId}, 'Confirm', ${userId + '@test.vn'}, 'active')`);
  await tx.execute(
    sql`INSERT INTO roles (id, tenant_id, name) VALUES (${roleId}, ${tenantId}, 'Confirm')`,
  );
  await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
    VALUES (${uuidv7()}, ${tenantId}, ${userId}, ${roleId}, NULL)`);
  await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes, resource_kind)
    VALUES (${serviceId}, ${tenantId}, 'Confirm', 30, 15, 'room')`);
  await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
    VALUES (${tenantId}, ${branchId}, ${serviceId})`);
  await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
    VALUES (${tenantId}, ${branchId}, ${userId})`);
  await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
    VALUES (${tenantId}, ${branchId}, ${userId}, ${serviceId})`);
  await tx.execute(sql`INSERT INTO resources (id, tenant_id, branch_id, name, kind)
    VALUES (${resourceId}, ${tenantId}, ${branchId}, 'Room', 'room')`);
  await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
    VALUES (${customerId}, ${tenantId}, 'customer_app'), (${otherCustomerId}, ${tenantId}, 'customer_app')`);
  const accountId = uuidv7();
  const conversationId = uuidv7();
  await tx.execute(sql`INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,created_by)
    VALUES (${accountId},${tenantId},${branchId},'zalo_personal',${userId})`);
  await tx.execute(sql`INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,
    customer_id,status,status_at,last_message_at) VALUES (${conversationId},${tenantId},${accountId},${branchId},
    'user',${customerId},${customerId},'new',now(),now())`);
  await tx.execute(sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, min_lead_minutes, max_advance_days)
    VALUES (${tenantId}, ${branchId}, 0, 90)`);
  await tx.execute(sql`INSERT INTO branch_opening_hours (tenant_id, branch_id, weekday, opens_at, closes_at)
    SELECT ${tenantId}, ${branchId}, n, '00:00'::time, '23:59'::time FROM generate_series(1,7) n`);
  return {
    tenantId,
    branchId,
    serviceId,
    userId,
    resourceId,
    customerId,
    otherCustomerId,
    conversationId,
    startsAt,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const setup = async () => {
  const tenantId = await createTestTenant();
  return withTenant(tenantId, (tx) => fixture(tx, tenantId));
};

/** A `proposed` appointment (original frame at startsAt, proposal 2 hours later) with its proposal
 * hold and two live proposal links. */
async function proposed(f: Fixture, customerId = f.customerId) {
  const appointmentId = uuidv7();
  const proposalStart = f.startsAt + 2 * HOUR;
  await withTenant(f.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,
      performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by,
      proposed_starts_at,proposed_ends_at,proposed_expires_at)
      VALUES (${appointmentId},${f.tenantId},${customerId},${f.branchId},${f.serviceId},
      ${f.userId},${f.resourceId},to_timestamp(${f.startsAt}/1000.0),
      to_timestamp(${f.startsAt}/1000.0)+interval '30 minutes',
      to_timestamp(${f.startsAt}/1000.0)+interval '45 minutes','proposed','staff',${f.userId},
      to_timestamp(${proposalStart}/1000.0),to_timestamp(${proposalStart}/1000.0)+interval '30 minutes',
      now()+interval '24 hours')`);
    for (let i = 0; i < 2; i++)
      await tx.execute(sql`INSERT INTO booking_links (id,tenant_id,customer_id,branch_id,conversation_id,
        purpose,appointment_id,token_digest,expires_at,created_by)
        VALUES (${uuidv7()},${f.tenantId},${customerId},${f.branchId},${f.conversationId},'proposal',
        ${appointmentId},${tokenDigest()},now()+interval '1 day',${f.userId})`);
  });
  await holds.holdProposal(f.tenantId, {
    appointmentId,
    ownerId: appointmentId,
    branchId: f.branchId,
    serviceId: f.serviceId,
    startsAt: proposalStart,
    performerUserId: f.userId,
  });
  const version = await withTenant(
    f.tenantId,
    async (tx) =>
      (
        await tx.execute<{ version: number }>(
          sql`SELECT version FROM appointments WHERE id=${appointmentId}`,
        )
      ).rows[0]!.version,
  );
  return { appointmentId, proposalStart, version };
}
const confirm = (
  f: Fixture,
  input: { appointmentId: string; customerId?: string; version: number },
  tenantId = f.tenantId,
) =>
  withTenant(tenantId, (tx) =>
    confirmProposalForCustomer(tx, audit, { customerId: f.customerId, ...input }),
  );

it('confirms the proposal for the owning customer and records the customer actor', async () => {
  const f = await setup();
  const p = await proposed(f);
  const result = await confirm(f, p);
  expect(result).toEqual({
    status: 'confirmed',
    startsAt: new Date(p.proposalStart).toISOString(),
    version: p.version + 1,
  });
  await withTenant(f.tenantId, async (tx) => {
    const row = (
      await tx.execute<Record<string, unknown>>(sql`SELECT status, version, starts_at,
        proposed_starts_at, proposed_ends_at, proposed_expires_at FROM appointments
        WHERE id=${p.appointmentId}`)
    ).rows[0]!;
    expect(row).toMatchObject({
      status: 'confirmed',
      version: p.version + 1,
      proposed_starts_at: null,
      proposed_ends_at: null,
      proposed_expires_at: null,
    });
    expect(new Date(row.starts_at as Date).getTime()).toBe(p.proposalStart);
    expect(
      (
        await tx.execute(sql`SELECT from_status, to_status, actor_kind, actor_user_id
          FROM appointment_status_history WHERE appointment_id=${p.appointmentId}
          AND to_status='confirmed'`)
      ).rows,
    ).toEqual([
      {
        from_status: 'proposed',
        to_status: 'confirmed',
        actor_kind: 'customer',
        actor_user_id: null,
      },
    ]);
    expect(
      (
        await tx.execute(sql`SELECT actor_kind, actor_id::text AS "actorId", "after" FROM audit_logs
          WHERE action='appointment.status_changed' AND object_id=${p.appointmentId}`)
      ).rows,
    ).toEqual([
      {
        actor_kind: 'customer',
        actorId: f.customerId,
        after: { from: 'proposed', to: 'confirmed' },
      },
    ]);
    expect(
      (
        await tx.execute(sql`SELECT id FROM appointment_holds
          WHERE appointment_id=${p.appointmentId} AND released_at IS NULL`)
      ).rows,
    ).toHaveLength(0);
    expect(
      (
        await tx.execute(sql`SELECT id FROM booking_links
          WHERE appointment_id=${p.appointmentId} AND purpose='proposal' AND revoked_at IS NULL`)
      ).rows,
    ).toHaveLength(0);
  });
});

it('answers 404 for another customer of the tenant and for another tenant', async () => {
  const f = await setup();
  const p = await proposed(f);
  await expect(confirm(f, { ...p, customerId: f.otherCustomerId })).rejects.toMatchObject({
    status: 404,
    code: 'NOT_FOUND',
  });
  const other = await setup();
  await expect(
    confirm(other, { ...p, customerId: other.customerId }, other.tenantId),
  ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  await expect(confirm(f, { ...p, appointmentId: 'not-a-uuid' })).rejects.toMatchObject({
    status: 404,
    code: 'NOT_FOUND',
  });
});

it('refuses a stale version and an appointment that is not proposed', async () => {
  const f = await setup();
  const p = await proposed(f);
  await expect(confirm(f, { ...p, version: p.version + 1 })).rejects.toMatchObject({
    status: 409,
    code: 'VERSION_CONFLICT',
  });
  const pendingId = uuidv7();
  await withTenant(f.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,
      performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by)
      VALUES (${pendingId},${f.tenantId},${f.customerId},${f.branchId},${f.serviceId},${f.userId},
      ${f.resourceId},to_timestamp(${f.startsAt + 5 * HOUR}/1000.0),
      to_timestamp(${f.startsAt + 5 * HOUR}/1000.0)+interval '30 minutes',
      to_timestamp(${f.startsAt + 5 * HOUR}/1000.0)+interval '45 minutes','pending','staff',${f.userId})`),
  );
  await expect(confirm(f, { appointmentId: pendingId, version: 1 })).rejects.toMatchObject({
    status: 409,
    code: 'VERSION_CONFLICT',
  });
});

it('refuses an expired proposal', async () => {
  const f = await setup();
  const p = await proposed(f);
  await asOwnerTenant(f.tenantId, (client) =>
    client.query(
      `UPDATE appointments SET proposed_expires_at = now() - interval '1 second' WHERE id = $1`,
      [p.appointmentId],
    ),
  );
  await expect(confirm(f, p)).rejects.toMatchObject({ status: 409, code: 'PROPOSAL_EXPIRED' });
});

it('answers SLOT_TAKEN when the proposed frame was taken, leaving the appointment proposed', async () => {
  const f = await setup();
  const p = await proposed(f);
  await withTenant(f.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,
      performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by)
      VALUES (${uuidv7()},${f.tenantId},${f.otherCustomerId},${f.branchId},${f.serviceId},${f.userId},
      ${f.resourceId},to_timestamp(${p.proposalStart}/1000.0),
      to_timestamp(${p.proposalStart}/1000.0)+interval '30 minutes',
      to_timestamp(${p.proposalStart}/1000.0)+interval '45 minutes','pending','staff',${f.userId})`),
  );
  await expect(confirm(f, p)).rejects.toMatchObject({ status: 409, code: 'SLOT_TAKEN' });
  await withTenant(f.tenantId, async (tx) => {
    expect(
      (
        await tx.execute<{ status: string }>(
          sql`SELECT status FROM appointments WHERE id=${p.appointmentId}`,
        )
      ).rows[0]!.status,
    ).toBe('proposed');
  });
});

it('lets the kept customer confirm the proposal of a customer merged into them', async () => {
  const f = await setup();
  const p = await proposed(f, f.otherCustomerId);
  await asOwnerTenant(f.tenantId, (client) =>
    client.query(`UPDATE customers SET merged_into_id = $1, merged_at = now() WHERE id = $2`, [
      f.customerId,
      f.otherCustomerId,
    ]),
  );
  const result = await confirm(f, p);
  expect(result.status).toBe('confirmed');
});
