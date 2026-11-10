// S3-11a, migration 0050: customer_phone_claims under real spa_app grants and FORCE RLS.
import { randomBytes } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, users, customers } from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { onFreshConnection, sqlState } from '../support/db.js';

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));

async function fixture() {
  const tenantId = await createTestTenant('Customer phone claims');
  const branchId = uuidv7();
  const userId = uuidv7();
  const customerId = uuidv7();
  const bidx = randomBytes(32);
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx.insert(users).values({ id: userId, tenantId, fullName: 'User', email: 'user@spa.vn' });
    await tx.insert(customers).values({
      id: customerId,
      tenantId,
      primaryBranchId: branchId,
      source: 'manual',
    });
  });
  return { tenantId, userId, customerId, bidx };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const claim = (f: Fixture, tenantId = f.tenantId, bidx: Buffer = f.bidx) =>
  sql`INSERT INTO customer_phone_claims (tenant_id,customer_id,value_bidx,created_by)
    VALUES (${tenantId},${f.customerId},${bidx},${f.userId})`;

afterAll(closeDatabase);

describe('customer_phone_claims as spa_app', () => {
  it('inserts a claim visible in its tenant and hidden from another tenant', async () => {
    const a = await fixture();
    const b = await fixture();
    expect((await asApp(a.tenantId, claim(a))).rowCount).toBe(1);
    const own = await asApp(
      a.tenantId,
      sql`SELECT customer_id, created_by, created_at FROM customer_phone_claims`,
    );
    expect(own.rows).toHaveLength(1);
    expect(own.rows[0]).toMatchObject({ customer_id: a.customerId, created_by: a.userId });
    expect(own.rows[0]?.created_at ?? null).not.toBeNull();
    const hidden = await asApp(
      b.tenantId,
      sql`SELECT * FROM customer_phone_claims WHERE tenant_id = ${a.tenantId}`,
    );
    expect(hidden.rows).toHaveLength(0);
  });

  it('rejects an insert for another tenant under the current tenant context', async () => {
    const a = await fixture();
    const b = await fixture();
    expect(await sqlState(asApp(b.tenantId, claim(a)))).toBe('42501');
  });

  it('cannot INSERT created_at (server-stamped)', async () => {
    const a = await fixture();
    const denied = asApp(
      a.tenantId,
      sql`INSERT INTO customer_phone_claims (tenant_id,customer_id,value_bidx,created_by,created_at)
        VALUES (${a.tenantId},${a.customerId},${a.bidx},${a.userId},now() - interval '1 day')`,
    );
    expect(await sqlState(denied)).toBe('42501');
  });

  it.each([
    ['UPDATE', sql`UPDATE customer_phone_claims SET created_by = created_by`],
    ['DELETE', sql`DELETE FROM customer_phone_claims`],
    ['TRUNCATE', sql`TRUNCATE customer_phone_claims`],
  ] as const)('cannot %s (append-only)', async (_name, statement) => {
    const a = await fixture();
    await asApp(a.tenantId, claim(a));
    expect(await sqlState(asApp(a.tenantId, statement))).toBe('42501');
    const kept = await asApp(a.tenantId, sql`SELECT 1 FROM customer_phone_claims`);
    expect(kept.rows).toHaveLength(1);
  });

  it('fails without tenant context (fresh spa_app connection)', async () => {
    const a = await fixture();
    await asApp(a.tenantId, claim(a));
    // 42704: unrecognized configuration parameter "app.tenant_id".
    const q = (text: string) => onFreshConnection((query) => query(text));
    expect(await sqlState(q('SELECT count(*) FROM customer_phone_claims'))).toBe('42704');
  });

  it('rejects a blind index that is not 32 bytes', async () => {
    const a = await fixture();
    const short = claim(a, a.tenantId, randomBytes(31));
    expect(await sqlState(asApp(a.tenantId, short))).toBe('23514');
  });

  it('rejects a duplicate claim and ON CONFLICT DO NOTHING inserts no row', async () => {
    const a = await fixture();
    await asApp(a.tenantId, claim(a));
    expect(await sqlState(asApp(a.tenantId, claim(a)))).toBe('23505');
    const ignored = await asApp(a.tenantId, sql`${claim(a)} ON CONFLICT DO NOTHING`);
    expect(ignored.rowCount).toBe(0);
  });

  it('rejects a customer or user of another tenant (composite FK)', async () => {
    const a = await fixture();
    const b = await fixture();
    const foreignCustomer = sql`INSERT INTO customer_phone_claims
      (tenant_id,customer_id,value_bidx,created_by)
      VALUES (${b.tenantId},${a.customerId},${b.bidx},${b.userId})`;
    expect(await sqlState(asApp(b.tenantId, foreignCustomer))).toBe('23503');
    const foreignUser = sql`INSERT INTO customer_phone_claims
      (tenant_id,customer_id,value_bidx,created_by)
      VALUES (${b.tenantId},${b.customerId},${b.bidx},${a.userId})`;
    expect(await sqlState(asApp(b.tenantId, foreignUser))).toBe('23503');
  });
});
