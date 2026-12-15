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
async function fixture(tx: Tx, tenantId: string, source = 'manual') {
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
  await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
    VALUES (${customerId}, ${tenantId}, ${source})`);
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

async function addPerformer(tx: Tx, fixtureData: Fixture, userId = uuidv7()) {
  await tx.execute(sql`INSERT INTO users (id,tenant_id,full_name,email,status)
    VALUES (${userId},${fixtureData.tenantId},'Additional',${userId + '@test.vn'},'active')`);
  await tx.execute(sql`INSERT INTO user_branch_roles (id,tenant_id,user_id,role_id,branch_id)
    SELECT ${uuidv7()},tenant_id,${userId},role_id,NULL FROM user_branch_roles
    WHERE user_id=${fixtureData.userId} LIMIT 1`);
  await tx.execute(sql`INSERT INTO branch_performers (tenant_id,branch_id,user_id)
    VALUES (${fixtureData.tenantId},${fixtureData.branchId},${userId})`);
  await tx.execute(sql`INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id)
    VALUES (${fixtureData.tenantId},${fixtureData.branchId},${userId},${fixtureData.serviceId})`);
  return userId;
}

async function pendingAppointment(
  tx: Tx,
  fixtureData: Fixture,
  performerUserId = fixtureData.userId,
  resourceId: string | null = fixtureData.resourceId,
  startsAt = fixtureData.startsAt,
) {
  const appointmentId = uuidv7();
  await tx.execute(sql`INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,
    performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by)
    VALUES (${appointmentId},${fixtureData.tenantId},${fixtureData.customerId},${fixtureData.branchId},
    ${fixtureData.serviceId},${performerUserId},${resourceId},to_timestamp(${startsAt}/1000.0),
    to_timestamp(${startsAt}/1000.0)+interval '30 minutes',
    to_timestamp(${startsAt}/1000.0)+interval '45 minutes','pending','staff',${fixtureData.userId})`);
  return appointmentId;
}

const conversion = (fixtureData: Fixture) => ({
  ownerId: fixtureData.linkId,
  customerId: fixtureData.customerId,
  serviceId: fixtureData.serviceId,
  source: 'booking_link' as const,
  bookingLinkId: fixtureData.linkId,
  consentTextVersion: 'v1',
  idempotencyKey: 'review-hold-conversion-0001',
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
    const unqualified = await addPerformer(
      tx,
      base,
      `00000000-0000-7000-8000-${tenantId.replaceAll('-', '').slice(-12)}`,
    );
    await tx.execute(sql`DELETE FROM staff_skills WHERE user_id=${unqualified}`);
    return { ...base, unqualified };
  });
  expect(f.unqualified < f.userId).toBe(true);
  const created = await service.createHold(tenantId, {
    ownerId: f.linkId,
    branchId: f.branchId,
    serviceId: f.serviceId,
    startsAt: f.startsAt,
  });
  expect(created.performerUserId).toBe(f.userId);
});

it.each(['booking', 'proposal'] as const)(
  'chooses the first free eligible performer for an any-performer %s hold',
  async (kind) => {
    const tenantId = await createTestTenant();
    const fixtureData = await withTenant(tenantId, async (tx) => {
      const base = await fixture(tx, tenantId);
      const freeUserId = await addPerformer(tx, base);
      const freeResourceId = uuidv7();
      await tx.execute(sql`INSERT INTO resources (id,tenant_id,branch_id,name,kind)
        VALUES (${freeResourceId},${tenantId},${base.branchId},'Second room','room')`);
      await pendingAppointment(tx, base);
      const appointmentId = await pendingAppointment(
        tx,
        base,
        freeUserId,
        freeResourceId,
        base.startsAt - 3_600_000,
      );
      return { ...base, freeUserId, freeResourceId, appointmentId };
    });
    expect(fixtureData.userId < fixtureData.freeUserId).toBe(true);
    const params = {
      ownerId: fixtureData.linkId,
      branchId: fixtureData.branchId,
      serviceId: fixtureData.serviceId,
      startsAt: fixtureData.startsAt,
    };
    const created =
      kind === 'booking'
        ? await service.createHold(tenantId, params)
        : await service.holdProposal(tenantId, {
            ...params,
            appointmentId: fixtureData.appointmentId,
          });
    await withTenant(tenantId, async (tx) => {
      expect(
        (
          await tx.execute(sql`SELECT performer_user_id::text AS "performerUserId",
            resource_id::text AS "resourceId" FROM appointment_holds WHERE id=${created.id}`)
        ).rows,
      ).toEqual([
        { performerUserId: fixtureData.freeUserId, resourceId: fixtureData.freeResourceId },
      ]);
    });
  },
);

it('converts a hold on R2 after the earlier resource R1 becomes free', async () => {
  const tenantId = await createTestTenant();
  const fixtureData = await withTenant(tenantId, async (tx) => {
    const base = await fixture(tx, tenantId);
    const otherUserId = await addPerformer(tx, base);
    const secondResourceId = uuidv7();
    await tx.execute(sql`INSERT INTO resources (id,tenant_id,branch_id,name,kind)
      VALUES (${secondResourceId},${tenantId},${base.branchId},'Second room','room')`);
    const occupyingId = await pendingAppointment(tx, base, otherUserId);
    return { ...base, secondResourceId, occupyingId };
  });
  expect(fixtureData.resourceId < fixtureData.secondResourceId).toBe(true);
  const created = await hold(fixtureData);
  expect(created.resourceId).toBe(fixtureData.secondResourceId);
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`UPDATE appointments SET status='cancelled'
    WHERE id=${fixtureData.occupyingId}`),
  );
  const appointment = await service.convertHoldToAppointment(tenantId, conversion(fixtureData));
  expect(appointment.status).toBe('pending');
  await withTenant(tenantId, async (tx) => {
    expect(
      (
        await tx.execute(sql`SELECT resource_id::text AS "resourceId" FROM appointments
      WHERE id=${appointment.id}`)
      ).rows,
    ).toEqual([{ resourceId: fixtureData.secondResourceId }]);
    expect(
      (await tx.execute(sql`SELECT 1 FROM appointment_holds WHERE id=${created.id}`)).rows,
    ).toHaveLength(0);
    expect(
      (
        await tx.execute(sql`SELECT from_status AS "fromStatus", to_status AS "toStatus",
      actor_kind AS "actorKind" FROM appointment_status_history WHERE appointment_id=${appointment.id}`)
      ).rows,
    ).toEqual([{ fromStatus: null, toStatus: 'pending', actorKind: 'customer' }]);
  });
});

it('converts a hold that was valid at creation when conversion moves inside minimum lead', async () => {
  const tenantId = await createTestTenant();
  const fixtureData = await withTenant(tenantId, async (tx) => {
    const base = await fixture(tx, tenantId);
    const now = (
      await tx.execute<{ now: number }>(
        sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now`,
      )
    ).rows[0]!.now;
    // 5 min of slack over the 120 min lead: a loaded suite run may take over a minute here. The
    // fixture opens 00:00-23:59 and the frame is 45 min, so a start from 22:00 local would run
    // out of the hours near midnight (SLOT_UNAVAILABLE, time-of-day flake): it moves 12 hours on.
    // The start must also sit on the 15 min step grid (START_NOT_ON_STEP, S18-03b): round up to
    // the next multiple of 15 minutes, which keeps the slack at 5 minutes or more.
    const plain = now + 125 * 60_000;
    const onStep = Math.ceil(plain / (15 * 60_000)) * (15 * 60_000);
    const localHour = Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Ho_Chi_Minh',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(onStep)),
    );
    const startsAt = localHour >= 22 ? onStep + 12 * 3_600_000 : onStep;
    await tx.execute(sql`UPDATE branch_booking_settings SET min_lead_minutes=120
      WHERE branch_id=${base.branchId}`);
    return { ...base, startsAt };
  });
  const created = await hold(fixtureData);
  await asOwnerTenant(tenantId, (client) =>
    client.query(
      `UPDATE appointment_holds SET created_at = clock_timestamp() - interval '2 minutes',
        expires_at = clock_timestamp() + interval '13 minutes' WHERE id = $1`,
      [created.id],
    ),
  );
  const appointment = await service.convertHoldToAppointment(tenantId, conversion(fixtureData));
  expect(appointment.status).toBe('pending');
  await withTenant(tenantId, async (tx) => {
    expect(
      (await tx.execute(sql`SELECT id FROM appointment_holds WHERE id=${created.id}`)).rows,
    ).toHaveLength(0);
  });
});

it('rejects conversion when a service requiring a resource is substituted for a resource-free hold', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, async (tx) => {
    const base = await fixture(tx, tenantId);
    const resourceFreeServiceId = uuidv7();
    await tx.execute(sql`INSERT INTO services (id,tenant_id,name,duration_minutes,cleanup_minutes,resource_kind)
      VALUES (${resourceFreeServiceId},${tenantId},'Resource-free service',30,15,NULL)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id,branch_id,service_id)
      VALUES (${tenantId},${base.branchId},${resourceFreeServiceId})`);
    await tx.execute(sql`INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id)
      VALUES (${tenantId},${base.branchId},${base.userId},${resourceFreeServiceId})`);
    return { ...base, resourceFreeServiceId };
  });
  const created = await service.createHold(tenantId, {
    ownerId: f.linkId,
    branchId: f.branchId,
    serviceId: f.resourceFreeServiceId,
    startsAt: f.startsAt,
    performerUserId: f.userId,
  });
  expect(created.resourceId).toBeNull();
  await expect(
    service.convertHoldToAppointment(tenantId, {
      ...conversion(f),
      serviceId: f.serviceId,
    }),
  ).rejects.toMatchObject({ status: 409, code: 'HOLD_SERVICE_MISMATCH' });
  await withTenant(tenantId, async (tx) => {
    expect((await tx.execute(sql`SELECT 1 FROM appointments`)).rows).toHaveLength(0);
  });
});

it('excludes the original pending appointment when proposing an overlapping time', async () => {
  const tenantId = await createTestTenant();
  const fixtureData = await withTenant(tenantId, async (tx) => {
    const base = await fixture(tx, tenantId);
    return { ...base, appointmentId: await pendingAppointment(tx, base) };
  });
  const proposedStart = fixtureData.startsAt + 30 * 60_000;
  await expect(
    service.createHold(tenantId, {
      ownerId: fixtureData.linkId,
      branchId: fixtureData.branchId,
      serviceId: fixtureData.serviceId,
      startsAt: proposedStart,
      performerUserId: fixtureData.userId,
    }),
  ).rejects.toMatchObject({ status: 409, code: 'SLOT_UNAVAILABLE' });
  const proposal = await service.holdProposal(tenantId, {
    ownerId: fixtureData.linkId,
    appointmentId: fixtureData.appointmentId,
    branchId: fixtureData.branchId,
    serviceId: fixtureData.serviceId,
    startsAt: proposedStart,
    performerUserId: fixtureData.userId,
  });
  expect(proposal.startsAt).toBe(proposedStart);
  expect(proposal.suggestedPerformerId).toBe(fixtureData.userId);
  await withTenant(tenantId, async (tx) => {
    expect(
      (await tx.execute(sql`SELECT status FROM appointments WHERE id=${fixtureData.appointmentId}`))
        .rows,
    ).toEqual([{ status: 'pending' }]);
    expect(
      (
        await tx.execute(sql`SELECT id::text FROM appointment_holds
      WHERE appointment_id=${fixtureData.appointmentId} AND released_at IS NULL`)
      ).rows,
    ).toEqual([{ id: proposal.id }]);
  });
});

it('maps an invalid proposal appointment UUID to BAD_REQUEST', async () => {
  const tenantId = await createTestTenant();
  const fixtureData = await withTenant(tenantId, (tx) => fixture(tx, tenantId));
  await expect(
    service.holdProposal(tenantId, {
      ownerId: fixtureData.linkId,
      appointmentId: 'invalid-uuid',
      branchId: fixtureData.branchId,
      serviceId: fixtureData.serviceId,
      startsAt: fixtureData.startsAt,
      performerUserId: fixtureData.userId,
    }),
  ).rejects.toMatchObject({ status: 422, code: 'BAD_REQUEST' });
  await withTenant(tenantId, async (tx) => {
    expect((await tx.execute(sql`SELECT 1 FROM appointment_holds`)).rows).toHaveLength(0);
  });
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

const sourceOf = (tenantId: string, customerId: string) =>
  withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{
          source: string;
        }>(sql`SELECT source FROM customers WHERE id=${customerId}`)
      ).rows[0]!.source,
  );

it('moves a zalo_sync customer to booking when a hold becomes an appointment (S15-22b)', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => fixture(tx, tenantId, 'zalo_sync'));
  expect(await sourceOf(tenantId, f.customerId)).toBe('zalo_sync');
  await hold(f);
  const appointment = await service.convertHoldToAppointment(tenantId, conversion(f));
  expect(appointment.status).toBe('pending');
  expect(await sourceOf(tenantId, f.customerId)).toBe('booking');
});

it('keeps a manual customer manual when a hold becomes an appointment (S15-22b)', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => fixture(tx, tenantId));
  await hold(f);
  await service.convertHoldToAppointment(tenantId, conversion(f));
  expect(await sourceOf(tenantId, f.customerId)).toBe('manual');
});

it('leaves a zalo_sync customer unchanged when the conversion is rejected (S15-22b)', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, async (tx) => {
    const base = await fixture(tx, tenantId, 'zalo_sync');
    const resourceFreeServiceId = uuidv7();
    await tx.execute(sql`INSERT INTO services (id,tenant_id,name,duration_minutes,cleanup_minutes,resource_kind)
      VALUES (${resourceFreeServiceId},${tenantId},'Resource-free service',30,15,NULL)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id,branch_id,service_id)
      VALUES (${tenantId},${base.branchId},${resourceFreeServiceId})`);
    await tx.execute(sql`INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id)
      VALUES (${tenantId},${base.branchId},${base.userId},${resourceFreeServiceId})`);
    return { ...base, resourceFreeServiceId };
  });
  await service.createHold(tenantId, {
    ownerId: f.linkId,
    branchId: f.branchId,
    serviceId: f.resourceFreeServiceId,
    startsAt: f.startsAt,
    performerUserId: f.userId,
  });
  await expect(
    service.convertHoldToAppointment(tenantId, { ...conversion(f), serviceId: f.serviceId }),
  ).rejects.toMatchObject({ status: 409, code: 'HOLD_SERVICE_MISMATCH' });
  expect(await sourceOf(tenantId, f.customerId)).toBe('zalo_sync');
});

const setMode = (tenantId: string, mode: 'step' | 'exact') =>
  withTenant(tenantId, (tx) =>
    tx.execute(
      sql`UPDATE tenants SET settings = settings || jsonb_build_object('booking', coalesce(settings->'booking','{}'::jsonb) || jsonb_build_object('startMode', ${mode}::text))`,
    ),
  );

// S18-03b: the service gates createHold, holdProposal and convertHoldToAppointment.
it('S18-03b: holdProposal refuses an off-step start in step mode and accepts it in exact mode', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, async (tx) => {
    const base = await fixture(tx, tenantId);
    return { ...base, appointmentId: await pendingAppointment(tx, base) };
  });
  const params = {
    ownerId: f.linkId,
    appointmentId: f.appointmentId,
    branchId: f.branchId,
    serviceId: f.serviceId,
    startsAt: f.startsAt + 2 * 3_600_000 + 17 * 60_000,
    performerUserId: f.userId,
  };
  await setMode(tenantId, 'step');
  await expect(service.holdProposal(tenantId, params)).rejects.toMatchObject({
    status: 422,
    code: 'START_NOT_ON_STEP',
  });
  await setMode(tenantId, 'exact');
  const proposal = await service.holdProposal(tenantId, params);
  expect(proposal.startsAt).toBe(params.startsAt);
});
it('S18-03b: converting an off-step hold after the mode flips to step is refused and leaves the hold', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => fixture(tx, tenantId));
  await setMode(tenantId, 'exact');
  const created = await service.createHold(tenantId, {
    ownerId: f.linkId,
    branchId: f.branchId,
    serviceId: f.serviceId,
    startsAt: f.startsAt + 17 * 60_000,
    performerUserId: f.userId,
  });
  await setMode(tenantId, 'step');
  await expect(service.convertHoldToAppointment(tenantId, conversion(f))).rejects.toMatchObject({
    status: 422,
    code: 'START_NOT_ON_STEP',
  });
  await withTenant(tenantId, async (tx) => {
    expect(
      (
        await tx.execute(
          sql`SELECT id::text FROM appointment_holds WHERE id=${created.id} AND released_at IS NULL`,
        )
      ).rows,
    ).toHaveLength(1);
    expect((await tx.execute(sql`SELECT id FROM appointments`)).rows).toHaveLength(0);
  });
});
