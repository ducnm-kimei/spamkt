// S3-04a, migration 0046: append-only column grants and RLS with real login roles.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, users, customers } from '../../src/db/schema/index.js';
import {
  closeDatabase,
  withTenant,
  withPlatform,
  withPlatformTenant,
} from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import {
  onFreshConnection,
  onGatewayConnection,
  onRelayConnection,
  failureOf,
  errorSqlState,
  sqlState,
} from '../support/db.js';

const tables = ['consents', 'customer_clinical_notes'] as const;
type Table = (typeof tables)[number];
const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));
const envelope = Buffer.alloc(40, 0xab);

/** consent: also a granted clinical_data consent, which a clinical note needs (S3-12a, 0051). */
async function fixture(consent = false) {
  const tenantId = await createTestTenant('Consents clinical notes');
  const branchId = uuidv7();
  const userId = uuidv7();
  const customerId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx.insert(users).values({ id: userId, tenantId, fullName: 'User', email: 'user@spa.vn' });
    await tx.insert(customers).values({
      id: customerId,
      tenantId,
      primaryBranchId: branchId,
      source: 'manual',
    });
    if (consent)
      await tx.execute(sql`INSERT INTO consents
        (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
        VALUES (${uuidv7()},${tenantId},${customerId},${branchId},'clinical_data','granted','v1','staff_attested',${userId})`);
  });
  return { tenantId, branchId, userId, customerId };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
/** The fixture a row of the table needs: a note needs a granted consent first. */
const fixtureFor = (table: Table) => fixture(table === 'customer_clinical_notes');

function insert(table: Table, a: Fixture, withCreatedAt = false): SQL {
  const extraColumn = withCreatedAt ? sql`,created_at` : sql``;
  const extraValue = withCreatedAt ? sql`,now()` : sql``;
  if (table === 'consents') {
    return sql`INSERT INTO consents
      (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by${extraColumn})
      VALUES (${uuidv7()},${a.tenantId},${a.customerId},${a.branchId},'clinical_data','granted','v1','staff_attested',${a.userId}${extraValue})`;
  }
  return sql`INSERT INTO customer_clinical_notes
    (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id${extraColumn})
    VALUES (${uuidv7()},${a.tenantId},${a.customerId},${a.branchId},'doctor_note',${envelope},1,${a.userId},${uuidv7()}${extraValue})`;
}

afterAll(closeDatabase);

describe('consents and clinical notes with real roles', () => {
  it.each(tables)(
    '%s permits column INSERT and SELECT, rejects created_at INSERT',
    async (table) => {
      const a = await fixtureFor(table);
      expect((await asApp(a.tenantId, insert(table, a))).rowCount).toBe(1);
      const rows = await asApp(a.tenantId, sql`SELECT * FROM ${sql.identifier(table)}`);
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]).toMatchObject({
        tenant_id: a.tenantId,
        customer_id: a.customerId,
        ...(table === 'consents' ? { status: 'granted' } : { body_enc: envelope }),
      });
      expect(await sqlState(asApp(a.tenantId, insert(table, a, true)))).toBe('42501');
    },
  );

  it.each([
    ['consents', 'status'],
    ['consents', 'created_at'],
    ['customer_clinical_notes', 'kind'],
    ['customer_clinical_notes', 'body_enc'],
  ] as const)('refuses UPDATE %s.%s', async (table, column) => {
    const a = await fixtureFor(table);
    await asApp(a.tenantId, insert(table, a));
    expect(
      await sqlState(
        asApp(
          a.tenantId,
          sql`UPDATE ${sql.identifier(table)}
        SET ${sql.identifier(column)} = ${sql.identifier(column)}`,
        ),
      ),
    ).toBe('42501');
  });

  it.each(tables)('%s refuses DELETE', async (table) => {
    const a = await fixtureFor(table);
    await asApp(a.tenantId, insert(table, a));
    expect(await sqlState(asApp(a.tenantId, sql`DELETE FROM ${sql.identifier(table)}`))).toBe(
      '42501',
    );
  });

  it.each(tables)(
    '%s hides A from B, rejects wrong tenant and cross-tenant customer',
    async (table) => {
      const a = await fixtureFor(table);
      const b = await fixtureFor(table);
      await asApp(a.tenantId, insert(table, a));
      await asApp(b.tenantId, insert(table, b));
      const rows = await asApp(b.tenantId, sql`SELECT * FROM ${sql.identifier(table)}`);
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]).toMatchObject({ tenant_id: b.tenantId });
      expect(await sqlState(asApp(b.tenantId, insert(table, a)))).toBe('42501');
      expect(
        await sqlState(asApp(b.tenantId, insert(table, { ...b, customerId: a.customerId }))),
      ).toBe('23503');
    },
  );

  it.each(tables)('%s fails closed without tenant context', async (table) => {
    const a = await fixtureFor(table);
    await asApp(a.tenantId, insert(table, a));
    const error = await failureOf(() =>
      onFreshConnection((q) => q(`SELECT * FROM public.${table}`)),
    );
    expect(errorSqlState(error)).toBe('42704');
  });

  // S3-12a (migration 0051, Q-28 (3a)): the INVOKER trigger refuses a note under spa_app RLS
  // until the customer's latest clinical_data consent is granted.
  it('refuses a clinical note without a granted consent (23514), accepts one after', async () => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, insert('customer_clinical_notes', a)))).toBe('23514');
    expect((await asApp(a.tenantId, insert('consents', a))).rowCount).toBe(1);
    expect((await asApp(a.tenantId, insert('customer_clinical_notes', a))).rowCount).toBe(1);
    const rows = await asApp(
      a.tenantId,
      sql`SELECT count(*)::int AS n FROM customer_clinical_notes`,
    );
    expect(rows.rows).toEqual([{ n: 1 }]);
  });

  it.each(tables)('%s denies platform, gateway and relay reads', async (table) => {
    const a = await fixtureFor(table);
    await asApp(a.tenantId, insert(table, a));
    const read = sql`SELECT 1 FROM public.${sql.identifier(table)}`;
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(read)))).toBe('42501');
    // Without tenant context, planning the PUBLIC RLS policy can fail with 42704
    // before the ACL check (as in platform-channel-health.test.ts). Both deny access.
    expect(['42501', '42704']).toContain(await sqlState(withPlatform((tx) => tx.execute(read))));
    expect(
      await sqlState(
        onGatewayConnection(async (q) => {
          await q('BEGIN');
          try {
            await q("SELECT set_config('app.tenant_id',$1,true)", [a.tenantId]);
            return await q(`SELECT 1 FROM public.${table}`);
          } finally {
            await q('ROLLBACK');
          }
        }),
      ),
    ).toBe('42501');
    // The relay probe also has no tenant context, so the same planning failure applies.
    expect(['42501', '42704']).toContain(
      await sqlState(onRelayConnection((q) => q(`SELECT 1 FROM public.${table}`))),
    );
  });
});
