// S12-01b: portal booking holds and conversion through HoldService, with the real
// lockPortalCustomerAndCheckCap as the hook (no route yet). Shares the lock/race path of the
// link-token hold (hold.test.ts).
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { HoldService, type PortalHoldHooks } from '../../src/modules/booking/hold.service.js';
import { lockPortalCustomerAndCheckCap } from '../../src/modules/booking/portal-booking-cap.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';

afterAll(closeDatabase);
const service = new HoldService();
const DAY = 86_400_000;
const tokenDigest = () => createHash('sha256').update(randomBytes(32)).digest();

async function fixture(tx: Tx, tenantId: string) {
  const startsAt = (
    await tx.execute<{ startsAt: number }>(sql`SELECT (extract(epoch FROM
    (date_trunc('day', clock_timestamp()) + interval '2 days' + interval '12 hours')) * 1000)::float8 AS "startsAt"`)
  ).rows[0]!.startsAt;
  const [branchId, serviceId, userId, resourceId, customerId, otherCustomerId, roleId, linkId] =
    Array.from({ length: 8 }, () => uuidv7()) as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
  await tx.execute(
    sql`INSERT INTO branches (id, tenant_id, name) VALUES (${branchId}, ${tenantId}, 'Portal')`,
  );
  await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
    VALUES (${userId}, ${tenantId}, 'Portal', ${userId + '@test.vn'}, 'active')`);
  await tx.execute(
    sql`INSERT INTO roles (id, tenant_id, name) VALUES (${roleId}, ${tenantId}, 'Portal')`,
  );
  await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
    VALUES (${uuidv7()}, ${tenantId}, ${userId}, ${roleId}, NULL)`);
  await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes, resource_kind)
    VALUES (${serviceId}, ${tenantId}, 'Portal', 30, 15, 'room')`);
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
  await tx.execute(sql`INSERT INTO booking_links (id, tenant_id, customer_id, branch_id, conversation_id,
    purpose, token_digest, expires_at, created_by)
    VALUES (${linkId}, ${tenantId}, ${customerId}, ${branchId}, ${conversationId}, 'booking', ${tokenDigest()},
      now() + interval '1 day', ${userId})`);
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
    linkId,
    startsAt,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const setup = async () => {
  const tenantId = await createTestTenant();
  return withTenant(tenantId, (tx) => fixture(tx, tenantId));
};

/** The hooks the portal route will pass: replay lookup by idempotency key, then lock and cap. */
const hooks = (f: Fixture, customerId: string, key?: string): PortalHoldHooks => ({
  before: async (tx) =>
    key
      ? (
          await tx.execute<{
            id: string;
            status: string;
          }>(sql`SELECT id::text, status FROM appointments
            WHERE source='customer_app' AND customer_id=${customerId}::uuid AND idempotency_key=${key}`)
        ).rows[0]
      : undefined,
  afterLock: (tx) => lockPortalCustomerAndCheckCap(tx, f.tenantId, customerId),
});
const portalHold = (f: Fixture, customerId = f.customerId, startsAt = f.startsAt) =>
  service.createHold(f.tenantId, {
    ownerId: customerId,
    branchId: f.branchId,
    serviceId: f.serviceId,
    startsAt,
    performerUserId: f.userId,
    portal: hooks(f, customerId),
  });
const portalConvert = (f: Fixture, holdId: string, key: string, customerId = f.customerId) =>
  service.convertHoldToAppointment(f.tenantId, {
    source: 'customer_app',
    ownerId: customerId,
    customerId,
    holdId,
    serviceId: f.serviceId,
    customerNote: 'portal note',
    idempotencyKey: key,
    portal: hooks(f, customerId, key),
  });

/** An appointment of the customer on another day (never in the way of the held frame). */
async function openAppointment(
  tx: Tx,
  f: Fixture,
  status: 'pending' | 'proposed' | 'confirmed',
  dayOffset: number,
  customerId = f.customerId,
) {
  const at = f.startsAt + dayOffset * DAY;
  const proposed =
    status === 'proposed'
      ? sql`, to_timestamp(${at}/1000.0), to_timestamp(${at}/1000.0)+interval '30 minutes', now()+interval '1 day'`
      : sql``;
  const proposedColumns =
    status === 'proposed' ? sql`,proposed_starts_at,proposed_ends_at,proposed_expires_at` : sql``;
  await tx.execute(sql`INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,
    performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source${proposedColumns})
    VALUES (${uuidv7()},${f.tenantId},${customerId},${f.branchId},${f.serviceId},${f.userId},${f.resourceId},
    to_timestamp(${at}/1000.0),to_timestamp(${at}/1000.0)+interval '30 minutes',
    to_timestamp(${at}/1000.0)+interval '45 minutes',${status},'customer_app'${proposed})`);
}
const liveHolds = (tx: Tx, customerId: string) =>
  tx.execute<{
    id: string;
    kind: string;
    customerId: string;
    linkId: string | null;
    minutes: number;
  }>(sql`SELECT id::text, kind, customer_id::text AS "customerId", booking_link_id::text AS "linkId",
    extract(epoch FROM expires_at - clock_timestamp())/60 AS minutes
    FROM appointment_holds WHERE customer_id=${customerId}::uuid AND released_at IS NULL`);
const sqlStateOf = (reason: unknown) => {
  const value = reason as { code?: string; cause?: { code?: string } };
  return value.code ?? value.cause?.code;
};

it('creates a portal hold for the customer with no booking link and a 15 minute expiry', async () => {
  const f = await setup();
  const created = await portalHold(f);
  expect(created.endsAt - created.startsAt).toBe(30 * 60_000);
  await withTenant(f.tenantId, async (tx) => {
    const rows = (await liveHolds(tx, f.customerId)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: created.id,
      kind: 'portal',
      customerId: f.customerId,
      linkId: null,
    });
    expect(Number(rows[0]!.minutes)).toBeGreaterThan(14);
    expect(Number(rows[0]!.minutes)).toBeLessThanOrEqual(15);
  });
});

it('replaces the customer hold: the first is released and one live row remains', async () => {
  const f = await setup();
  const first = await portalHold(f);
  const second = await portalHold(f, f.customerId, f.startsAt + 2 * 3_600_000);
  expect(second.id).not.toBe(first.id);
  await withTenant(f.tenantId, async (tx) => {
    const rows = (await liveHolds(tx, f.customerId)).rows;
    expect(rows.map((r) => r.id)).toEqual([second.id]);
  });
});

it('gives the last slot to one of two customers racing for it', async () => {
  const f = await setup();
  const results = await Promise.allSettled([
    portalHold(f, f.customerId),
    portalHold(f, f.otherCustomerId),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
  expect(rejected.reason).toMatchObject({ code: 'SLOT_UNAVAILABLE' });
});

it('lets a portal hold and a link-token hold race for one slot: exactly one wins', async () => {
  const f = await setup();
  const results = await Promise.allSettled([
    portalHold(f),
    service.createHold(f.tenantId, {
      ownerId: f.linkId,
      branchId: f.branchId,
      serviceId: f.serviceId,
      startsAt: f.startsAt,
      performerUserId: f.userId,
    }),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
});

it('rolls back a replacement when a hook throws: the previous hold stays live', async () => {
  const f = await setup();
  const first = await portalHold(f);
  await withTenant(f.tenantId, async (tx) => {
    for (const day of [3, 4, 5]) await openAppointment(tx, f, 'pending', day);
  });
  await expect(portalHold(f, f.customerId, f.startsAt + 2 * 3_600_000)).rejects.toMatchObject({
    code: 'TOO_MANY_PENDING',
  });
  await withTenant(f.tenantId, async (tx) => {
    expect((await liveHolds(tx, f.customerId)).rows.map((r) => r.id)).toEqual([first.id]);
  });
});

it('converts a portal hold into a pending customer_app appointment', async () => {
  const f = await setup();
  const created = await portalHold(f);
  const appointment = await portalConvert(f, created.id, 'portal-key-0000001');
  expect(appointment.status).toBe('pending');
  await withTenant(f.tenantId, async (tx) => {
    const row = (
      await tx.execute<
        Record<string, unknown>
      >(sql`SELECT source, status, customer_id::text AS "customerId",
        booking_link_id, created_by, consent_text_version, consented_at, customer_note, idempotency_key
        FROM appointments WHERE id=${appointment.id}`)
    ).rows[0];
    expect(row).toMatchObject({
      source: 'customer_app',
      status: 'pending',
      customerId: f.customerId,
      booking_link_id: null,
      created_by: null,
      consent_text_version: null,
      consented_at: null,
      customer_note: 'portal note',
      idempotency_key: 'portal-key-0000001',
    });
    expect(
      (
        await tx.execute(sql`SELECT from_status, to_status, actor_kind, actor_user_id
          FROM appointment_status_history WHERE appointment_id=${appointment.id}`)
      ).rows,
    ).toEqual([
      { from_status: null, to_status: 'pending', actor_kind: 'customer', actor_user_id: null },
    ]);
    expect(
      (
        await tx.execute(sql`SELECT payload FROM outbox_events
          WHERE event_type='appointment.pending' AND payload->>'appointmentId'=${appointment.id}`)
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await tx.execute(sql`SELECT actor_kind, actor_id::text AS "actorId", "after" FROM audit_logs
          WHERE action='appointment.requested' AND object_id=${appointment.id}`)
      ).rows,
    ).toEqual([
      { actor_kind: 'customer', actorId: f.customerId, after: { source: 'customer_app' } },
    ]);
    expect(
      (
        await tx.execute(
          sql`SELECT id FROM appointment_holds WHERE customer_id=${f.customerId}::uuid`,
        )
      ).rows,
    ).toHaveLength(0);
    // S12-02 owns the portal notices: no "received" message is queued here.
    expect((await tx.execute(sql`SELECT id FROM messages`)).rows).toHaveLength(0);
  });
});

it('replays the same idempotency key to the same appointment, also when sent twice at once', async () => {
  const f = await setup();
  const created = await portalHold(f);
  const first = await portalConvert(f, created.id, 'portal-key-0000002');
  const again = await portalConvert(f, created.id, 'portal-key-0000002');
  expect(again.id).toBe(first.id);

  const g = await setup();
  const hold = await portalHold(g);
  const [a, b] = await Promise.all([
    portalConvert(g, hold.id, 'portal-key-0000003'),
    portalConvert(g, hold.id, 'portal-key-0000003'),
  ]);
  expect(a.id).toBe(b.id);
  await withTenant(g.tenantId, async (tx) => {
    expect((await tx.execute(sql`SELECT id FROM appointments`)).rows).toHaveLength(1);
    expect(
      (await tx.execute(sql`SELECT id FROM audit_logs WHERE action='appointment.requested'`)).rows,
    ).toHaveLength(1);
  });
});

it('refuses a hold of another customer, another tenant or an expired hold without a row', async () => {
  const f = await setup();
  const other = await setup();
  const otherCustomerHold = await portalHold(f, f.otherCustomerId);
  const otherTenantHold = await portalHold(other);
  await expect(portalConvert(f, otherCustomerHold.id, 'portal-key-0000004')).rejects.toMatchObject({
    code: 'HOLD_EXPIRED',
  });
  await expect(portalConvert(f, otherTenantHold.id, 'portal-key-0000005')).rejects.toMatchObject({
    code: 'HOLD_EXPIRED',
  });
  // The slot at f.startsAt is legitimately still held by the other customer: use another free slot.
  const own = await portalHold(f, f.customerId, f.startsAt + 2 * 3_600_000);
  await asOwnerTenant(f.tenantId, (client) =>
    client.query(
      `UPDATE appointment_holds SET created_at = now() - interval '2 minutes',
        expires_at = now() - interval '1 second' WHERE id = $1`,
      [own.id],
    ),
  );
  await expect(portalConvert(f, own.id, 'portal-key-0000006')).rejects.toMatchObject({
    code: 'HOLD_EXPIRED',
  });
  await withTenant(f.tenantId, async (tx) => {
    expect((await tx.execute(sql`SELECT id FROM appointments`)).rows).toHaveLength(0);
  });
});

it('counts only pending and proposed customer_app appointments against the cap of three', async () => {
  const f = await setup();
  await withTenant(f.tenantId, async (tx) => {
    await openAppointment(tx, f, 'pending', 3);
    await openAppointment(tx, f, 'pending', 4);
    await openAppointment(tx, f, 'confirmed', 5);
  });
  const created = await portalHold(f);
  expect((await portalConvert(f, created.id, 'portal-key-0000007')).status).toBe('pending');

  const g = await setup();
  await withTenant(g.tenantId, async (tx) => {
    await openAppointment(tx, g, 'pending', 3);
    await openAppointment(tx, g, 'pending', 4);
    await openAppointment(tx, g, 'proposed', 5);
  });
  await expect(portalHold(g)).rejects.toMatchObject({ code: 'TOO_MANY_PENDING' });
});

it('does not deadlock when one customer holds and converts at the same time', async () => {
  const f = await setup();
  const created = await portalHold(f);
  const results = await Promise.allSettled([
    portalHold(f, f.customerId, f.startsAt + 2 * 3_600_000),
    portalConvert(f, created.id, 'portal-key-0000008'),
  ]);
  for (const result of results)
    if (result.status === 'rejected') expect(sqlStateOf(result.reason)).not.toBe('40P01');
  await withTenant(f.tenantId, async (tx) => {
    expect((await liveHolds(tx, f.customerId)).rows.length).toBeLessThanOrEqual(1);
    expect(
      (await tx.execute(sql`SELECT id FROM appointments WHERE source='customer_app'`)).rows.length,
    ).toBeLessThanOrEqual(1);
  });
});
