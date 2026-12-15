import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { HoldService } from '../../src/modules/booking/hold.service.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const service = new HoldService();
const tokenDigest = () => createHash('sha256').update(randomBytes(32)).digest();
const sqlState = (error: unknown): string | undefined => {
  if (!error || typeof error !== 'object') return undefined;
  const value = error as { code?: unknown; cause?: { code?: unknown } };
  return typeof value.code === 'string'
    ? value.code
    : typeof value.cause?.code === 'string'
      ? value.cause.code
      : undefined;
};
async function setup(tx: Tx, tenantId: string) {
  const start = (
    await tx.execute<{ start: number }>(sql`SELECT (extract(epoch FROM
    (date_trunc('day', clock_timestamp()) + interval '2 days' + interval '12 hours')) * 1000)::float8 AS start`)
  ).rows[0]!.start;
  const [branch, other, svc, user, resource, customer, role, link, conversation] = Array.from(
    { length: 9 },
    () => uuidv7(),
  ) as [string, string, string, string, string, string, string, string, string];
  await tx.execute(
    sql`INSERT INTO branches (id, tenant_id, name) VALUES (${branch},${tenantId},'Race'),(${other},${tenantId},'Race 2')`,
  );
  await tx.execute(
    sql`INSERT INTO users (id, tenant_id, full_name, email, status) VALUES (${user},${tenantId},'Race',${user + '@t.vn'},'active')`,
  );
  await tx.execute(
    sql`INSERT INTO roles (id, tenant_id, name) VALUES (${role},${tenantId},'Race')`,
  );
  await tx.execute(
    sql`INSERT INTO user_branch_roles (id,tenant_id,user_id,role_id,branch_id) VALUES (${uuidv7()},${tenantId},${user},${role},NULL)`,
  );
  await tx.execute(
    sql`INSERT INTO services (id,tenant_id,name,duration_minutes,cleanup_minutes,resource_kind) VALUES (${svc},${tenantId},'Race',30,0,'room')`,
  );
  await tx.execute(
    sql`INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (${tenantId},${branch},${svc}),(${tenantId},${other},${svc})`,
  );
  await tx.execute(
    sql`INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (${tenantId},${branch},${user}),(${tenantId},${other},${user})`,
  );
  await tx.execute(
    sql`INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id) VALUES (${tenantId},${branch},${user},${svc}),(${tenantId},${other},${user},${svc})`,
  );
  await tx.execute(
    sql`INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (${resource},${tenantId},${branch},'Race','room')`,
  );
  await tx.execute(sql`INSERT INTO resources (id,tenant_id,branch_id,name,kind)
    VALUES (${uuidv7()},${tenantId},${other},'Race 2','room')`);
  await tx.execute(
    sql`INSERT INTO customers (id,tenant_id,source) VALUES (${customer},${tenantId},'manual')`,
  );
  const account = uuidv7();
  const otherAccount = uuidv7();
  const otherConversation = uuidv7();
  await tx.execute(sql`INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,created_by)
    VALUES (${account},${tenantId},${branch},'zalo_personal',${user}),
      (${otherAccount},${tenantId},${other},'zalo_personal',${user})`);
  await tx.execute(sql`INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
    VALUES (${conversation},${tenantId},${account},${branch},'user',${customer},${customer},'new',now(),now())`);
  await tx.execute(sql`INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
    VALUES (${otherConversation},${tenantId},${otherAccount},${other},'user',${customer},${customer},'new',now(),now())`);
  await tx.execute(sql`INSERT INTO booking_links (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
    VALUES (${link},${tenantId},${customer},${branch},${conversation},'booking',${tokenDigest()},now()+interval '1 day',${user})`);
  const owners = [link, ...Array.from({ length: 19 }, () => uuidv7())];
  for (const [index, ownerId] of owners.entries()) {
    if (index === 0) continue;
    const isOtherBranch = index % 2 === 1;
    await tx.execute(sql`INSERT INTO booking_links (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
      VALUES (${ownerId},${tenantId},${customer},${isOtherBranch ? other : branch},
        ${isOtherBranch ? otherConversation : conversation},'booking',${tokenDigest()},now()+interval '1 day',${user})`);
  }
  await tx.execute(
    sql`INSERT INTO branch_booking_settings (tenant_id,branch_id,min_lead_minutes,max_advance_days) VALUES (${tenantId},${branch},0,90),(${tenantId},${other},0,90)`,
  );
  await tx.execute(sql`INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at)
    SELECT ${tenantId},b,n,'00:00','23:59' FROM unnest(ARRAY[${branch}::uuid,${other}::uuid]) b CROSS JOIN generate_series(1,7) n`);
  return { branch, other, svc, user, resource, customer, link, owners, start };
}

it('serializes 20 final-slot holds including requests at two branches for one performer', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => setup(tx, tenantId));
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) =>
      service.createHold(tenantId, {
        ownerId: f.owners[i]!,
        branchId: i % 2 ? f.other : f.branch,
        serviceId: f.svc,
        startsAt: f.start,
        performerUserId: f.user,
      }),
    ),
  );
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(
    results.filter(
      (r) => r.status === 'rejected' && (r.reason as { code?: string }).code === 'SLOT_UNAVAILABLE',
    ),
  ).toHaveLength(19);
});

it('converts one of two competing holds without overlapping appointments', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => setup(tx, tenantId));
  const ownerIds = [f.owners[0]!, f.owners[2]!];
  const holds = await Promise.all(
    ownerIds.map((ownerId) =>
      service
        .createHold(tenantId, {
          ownerId,
          branchId: f.branch,
          serviceId: f.svc,
          startsAt: f.start,
          performerUserId: f.user,
        })
        .catch((error: unknown) => error),
    ),
  );
  const successfulOwner = holds.findIndex((result) => !(result instanceof Error));
  expect(successfulOwner).toBeGreaterThanOrEqual(0);
  const ownerId = ownerIds[successfulOwner]!;
  const customerId = f.customer;
  const linkId = ownerId;
  const converted = await service.convertHoldToAppointment(tenantId, {
    ownerId,
    customerId,
    serviceId: f.svc,
    source: 'booking_link',
    bookingLinkId: linkId,
    consentTextVersion: 'v1',
    idempotencyKey: 'race-key-0001',
  });
  expect(converted.status).toBe('pending');
  const count = await withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM appointments WHERE starts_at=to_timestamp(${f.start}/1000.0)`,
        )
      ).rows[0]!.n,
  );
  expect(count).toBe(1);
});

it('serializes replacing and converting the same owner hold without deadlock', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => setup(tx, tenantId));
  const ownerId = f.owners[0]!;
  await service.createHold(tenantId, {
    ownerId,
    branchId: f.branch,
    serviceId: f.svc,
    startsAt: f.start,
    performerUserId: f.user,
  });
  const outcomes = await Promise.allSettled([
    service.createHold(tenantId, {
      ownerId,
      branchId: f.branch,
      serviceId: f.svc,
      startsAt: f.start + 30 * 60_000,
      performerUserId: f.user,
    }),
    service.convertHoldToAppointment(tenantId, {
      ownerId,
      customerId: f.customer,
      serviceId: f.svc,
      source: 'booking_link',
      bookingLinkId: ownerId,
      consentTextVersion: 'v1',
      idempotencyKey: 'replace-race-0001',
    }),
  ]);
  expect(
    outcomes.some((result) => result.status === 'rejected' && sqlState(result.reason) === '40P01'),
  ).toBe(false);
});

it('does not let another tenant see or reserve this tenant hold', async () => {
  const tenantA = await createTestTenant();
  const tenantB = await createTestTenant();
  const f = await withTenant(tenantA, (tx) => setup(tx, tenantA));
  await service.createHold(tenantA, {
    ownerId: f.link,
    branchId: f.branch,
    serviceId: f.svc,
    startsAt: f.start,
    performerUserId: f.user,
  });
  const visible = await withTenant(
    tenantB,
    async (tx) =>
      (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM appointment_holds`))
        .rows[0]!.n,
  );
  expect(visible).toBe(0);
});

const setMode = (tenantId: string, mode: 'step' | 'exact') =>
  withTenant(tenantId, (tx) =>
    tx.execute(
      sql`UPDATE tenants SET settings = settings || jsonb_build_object('booking', coalesce(settings->'booking','{}'::jsonb) || jsonb_build_object('startMode', ${mode}::text))`,
    ),
  );

// S18-03b: the start gate runs before any frame lock or hold write.
it('S18-03b: 20 concurrent exact-mode holds at an off-step minute still serialize to one winner', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => setup(tx, tenantId));
  await setMode(tenantId, 'exact');
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) =>
      service.createHold(tenantId, {
        ownerId: f.owners[i]!,
        branchId: i % 2 ? f.other : f.branch,
        serviceId: f.svc,
        startsAt: f.start + 17 * 60_000,
        performerUserId: f.user,
      }),
    ),
  );
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(
    results.filter(
      (r) => r.status === 'rejected' && (r.reason as { code?: string }).code === 'SLOT_UNAVAILABLE',
    ),
  ).toHaveLength(19);
});
it('S18-03b: 20 concurrent step-mode holds at the same off-step minute all fail with START_NOT_ON_STEP', async () => {
  const tenantId = await createTestTenant();
  const f = await withTenant(tenantId, (tx) => setup(tx, tenantId));
  await setMode(tenantId, 'step');
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) =>
      service.createHold(tenantId, {
        ownerId: f.owners[i]!,
        branchId: i % 2 ? f.other : f.branch,
        serviceId: f.svc,
        startsAt: f.start + 17 * 60_000,
        performerUserId: f.user,
      }),
    ),
  );
  expect(
    results.filter(
      (r) =>
        r.status === 'rejected' && (r.reason as { code?: string }).code === 'START_NOT_ON_STEP',
    ),
  ).toHaveLength(20);
  const holds = await withTenant(tenantId, (tx) =>
    tx.execute(sql`SELECT id FROM appointment_holds`),
  );
  expect(holds.rows).toHaveLength(0);
});
