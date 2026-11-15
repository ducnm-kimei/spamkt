import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, expect, it } from 'vitest';
import { HoldService } from '../../src/modules/booking/hold.service.js';
import {
  HOLD_CLEANUP_HANDLERS,
  HOLD_CLEANUP_JOB,
  holdCleanupJobId,
  holdCleanupHandlers,
} from '../../src/modules/booking/hold-cleanup.job.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { sql as drizzleSql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

afterAll(closeDatabase);
const service = new HoldService();
const tokenDigest = () => createHash('sha256').update(randomBytes(32)).digest();
async function setup(tx: Tx, tenantId: string) {
  const startsAt = (
    await tx.execute<{ startsAt: number }>(sql`SELECT (extract(epoch FROM
    (date_trunc('day', clock_timestamp()) + interval '2 days' + interval '12 hours')) * 1000)::float8 AS "startsAt"`)
  ).rows[0]!.startsAt;
  const [branch, svc, user, resource, customer, role, link] = Array.from({ length: 7 }, () =>
    uuidv7(),
  ) as [string, string, string, string, string, string, string];
  await tx.execute(
    sql`INSERT INTO branches (id,tenant_id,name) VALUES (${branch},${tenantId},'Cleanup')`,
  );
  await tx.execute(
    sql`INSERT INTO users (id,tenant_id,full_name,email,status) VALUES (${user},${tenantId},'Cleanup',${user + '@t.vn'},'active')`,
  );
  await tx.execute(
    sql`INSERT INTO roles (id,tenant_id,name) VALUES (${role},${tenantId},'Cleanup')`,
  );
  await tx.execute(
    sql`INSERT INTO user_branch_roles (id,tenant_id,user_id,role_id,branch_id) VALUES (${uuidv7()},${tenantId},${user},${role},NULL)`,
  );
  await tx.execute(
    sql`INSERT INTO services (id,tenant_id,name,duration_minutes,cleanup_minutes,resource_kind) VALUES (${svc},${tenantId},'Cleanup',30,0,'room')`,
  );
  await tx.execute(
    sql`INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (${tenantId},${branch},${svc})`,
  );
  await tx.execute(
    sql`INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (${tenantId},${branch},${user})`,
  );
  await tx.execute(
    sql`INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id) VALUES (${tenantId},${branch},${user},${svc})`,
  );
  await tx.execute(
    sql`INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (${resource},${tenantId},${branch},'Cleanup','room')`,
  );
  await tx.execute(
    sql`INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (${customer},${tenantId},${branch},'manual')`,
  );
  const account = uuidv7();
  const conversation = uuidv7();
  await tx.execute(sql`INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,created_by)
    VALUES (${account},${tenantId},${branch},'zalo_personal',${user})`);
  await tx.execute(sql`INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
    VALUES (${conversation},${tenantId},${account},${branch},'user',${customer},${customer},'new',now(),now())`);
  await tx.execute(sql`INSERT INTO booking_links (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
    VALUES (${link},${tenantId},${customer},${branch},${conversation},'booking',${tokenDigest()},now()+interval '1 day',${user})`);
  await tx.execute(
    sql`INSERT INTO branch_booking_settings (tenant_id,branch_id,min_lead_minutes,max_advance_days) VALUES (${tenantId},${branch},0,90)`,
  );
  await tx.execute(
    sql`INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) SELECT ${tenantId},${branch},n,'00:00','23:59' FROM generate_series(1,7) n`,
  );
  return { branch, svc, user, link, startsAt };
}

it('cleans released and expired holds in idempotent tenant batches, preserving live rows and other tenants', async () => {
  const tenantA = await createTestTenant();
  const tenantB = await createTestTenant();
  const a = await withTenant(tenantA, (tx) => setup(tx, tenantA));
  const b = await withTenant(tenantB, (tx) => setup(tx, tenantB));
  const expired = await service.createHold(tenantA, {
    ownerId: a.link,
    branchId: a.branch,
    serviceId: a.svc,
    startsAt: a.startsAt,
    performerUserId: a.user,
  });
  await asOwnerTenant(tenantA, (client) =>
    client.query(
      `UPDATE appointment_holds SET created_at = now() - interval '2 minutes',
        expires_at = now() - interval '1 second' WHERE id = $1`,
      [expired.id],
    ),
  );
  const live = await service.createHold(tenantA, {
    ownerId: a.link,
    branchId: a.branch,
    serviceId: a.svc,
    startsAt: a.startsAt + 86_400_000,
    performerUserId: a.user,
  });
  const foreign = await service.createHold(tenantB, {
    ownerId: b.link,
    branchId: b.branch,
    serviceId: b.svc,
    startsAt: b.startsAt,
    performerUserId: b.user,
  });
  const handler = HOLD_CLEANUP_HANDLERS[HOLD_CLEANUP_JOB]![1]!;
  if (!('handle' in handler)) throw new Error('hold cleanup handler must be transactional');
  await withTenant(tenantA, (tx) =>
    handler.handle(tx, {}, { tenantId: tenantA, jobId: holdCleanupJobId(tenantA, 1_800_000) }),
  );
  await withTenant(tenantA, (tx) =>
    handler.handle(tx, {}, { tenantId: tenantA, jobId: holdCleanupJobId(tenantA, 1_800_000) }),
  );
  const aRows = await withTenant(tenantA, async (tx) =>
    (
      await tx.execute<{ id: string }>(drizzleSql`SELECT id::text AS id FROM appointment_holds`)
    ).rows.map((x) => x.id),
  );
  const bRows = await withTenant(tenantB, async (tx) =>
    (
      await tx.execute<{ id: string }>(drizzleSql`SELECT id::text AS id FROM appointment_holds`)
    ).rows.map((x) => x.id),
  );
  expect(aRows).toEqual([live.id]);
  expect(bRows).toContain(foreign.id);
  expect(holdCleanupHandlers()).toBeDefined();
});
