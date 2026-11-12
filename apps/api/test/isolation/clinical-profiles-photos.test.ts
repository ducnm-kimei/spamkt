// S3-04b, migration 0047: clinical profile (no DELETE) and photo metadata (no UPDATE) column
// grants and RLS with real login roles. Envelopes are fake bytes, never real health text.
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

const tables = ['customer_clinical_profiles', 'customer_clinical_photos'] as const;
const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));
const envelope = Buffer.alloc(40, 0xab);

async function fixture() {
  const tenantId = await createTestTenant('Clinical profiles photos');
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
    // S3-12a (migration 0051): clinical rows need a granted clinical_data consent first.
    await tx.execute(sql`INSERT INTO consents
      (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
      VALUES (${uuidv7()},${tenantId},${customerId},${branchId},'clinical_data','granted','v1','staff_attested',${userId})`);
  });
  return { tenantId, branchId, userId, customerId };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function insertProfile(
  a: Fixture,
  id: string = uuidv7(),
  extra?: { column: 'version' | 'created_at'; value: SQL },
): SQL {
  const extraColumn = extra ? sql`,${sql.identifier(extra.column)}` : sql``;
  const extraValue = extra ? sql`,${extra.value}` : sql``;
  return sql`INSERT INTO customer_clinical_profiles
    (id,tenant_id,customer_id,skin_condition_enc,allergies_enc,contraindications_enc,key_version,updated_by${extraColumn})
    VALUES (${id},${a.tenantId},${a.customerId},${envelope},${envelope},NULL,1,${a.userId}${extraValue})`;
}

function insertPhoto(a: Fixture, id: string = uuidv7(), withCreatedAt = false): SQL {
  const key = `tenants/${a.tenantId}/clinical/${a.customerId}/${uuidv7()}.jpg`;
  const extraColumn = withCreatedAt ? sql`,created_at` : sql``;
  const extraValue = withCreatedAt ? sql`,now()` : sql``;
  return sql`INSERT INTO customer_clinical_photos
    (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,taken_on,uploaded_by${extraColumn})
    VALUES (${id},${a.tenantId},${a.customerId},'before',${key},'image/jpeg',1024,NULL,${a.userId}${extraValue})`;
}

const insertRow = (table: (typeof tables)[number], a: Fixture) =>
  table === 'customer_clinical_profiles' ? insertProfile(a) : insertPhoto(a);

afterAll(closeDatabase);

describe('clinical profiles and photos with real roles', () => {
  it('spa_app inserts a profile and a photo by column and reads them back', async () => {
    const a = await fixture();
    const profileId = uuidv7();
    const photoId = uuidv7();
    expect((await asApp(a.tenantId, insertProfile(a, profileId))).rowCount).toBe(1);
    expect((await asApp(a.tenantId, insertPhoto(a, photoId))).rowCount).toBe(1);
    const profiles = await asApp(a.tenantId, sql`SELECT * FROM customer_clinical_profiles`);
    expect(profiles.rows).toHaveLength(1);
    expect(profiles.rows[0]).toMatchObject({
      id: profileId,
      tenant_id: a.tenantId,
      customer_id: a.customerId,
      skin_condition_enc: envelope,
      contraindications_enc: null,
      version: 1,
    });
    const photos = await asApp(a.tenantId, sql`SELECT * FROM customer_clinical_photos`);
    expect(photos.rows).toHaveLength(1);
    expect(photos.rows[0]).toMatchObject({
      id: photoId,
      customer_id: a.customerId,
      kind: 'before',
    });
  });

  it.each([
    ['version', sql`2`],
    ['created_at', sql`now()`],
  ] as const)('refuses a profile INSERT that sets %s', async (column, value) => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, insertProfile(a, uuidv7(), { column, value })))).toBe(
      '42501',
    );
  });

  it('refuses a photo INSERT that sets created_at', async () => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, insertPhoto(a, uuidv7(), true)))).toBe('42501');
  });

  it.each([
    ['skin_condition_enc', sql`${envelope}`],
    ['allergies_enc', sql`${envelope}`],
    ['contraindications_enc', sql`${envelope}`],
    ['key_version', sql`2`],
    ['version', sql`version + 1`],
    ['updated_by', sql`updated_by`],
    ['updated_at', sql`now()`],
  ] as const)('permits profile UPDATE of %s', async (column, value) => {
    const a = await fixture();
    await asApp(a.tenantId, insertProfile(a));
    const result = await asApp(
      a.tenantId,
      sql`UPDATE customer_clinical_profiles SET ${sql.identifier(column)} = ${value}`,
    );
    expect(result.rowCount).toBe(1);
  });

  it('optimistic lock: a second UPDATE holding version 1 updates nothing', async () => {
    const a = await fixture();
    const profileId = uuidv7();
    await asApp(a.tenantId, insertProfile(a, profileId));
    const bump = sql`UPDATE customer_clinical_profiles
      SET allergies_enc = ${envelope}, version = version + 1, updated_at = now()
      WHERE id = ${profileId} AND version = 1`;
    expect((await asApp(a.tenantId, bump)).rowCount).toBe(1);
    expect((await asApp(a.tenantId, bump)).rowCount).toBe(0);
  });

  it.each(['customer_id', 'tenant_id', 'created_at'] as const)(
    'refuses profile UPDATE of %s',
    async (column) => {
      const a = await fixture();
      await asApp(a.tenantId, insertProfile(a));
      expect(
        await sqlState(
          asApp(
            a.tenantId,
            sql`UPDATE customer_clinical_profiles
              SET ${sql.identifier(column)} = ${sql.identifier(column)}`,
          ),
        ),
      ).toBe('42501');
    },
  );

  it('refuses profile DELETE', async () => {
    const a = await fixture();
    await asApp(a.tenantId, insertProfile(a));
    expect(await sqlState(asApp(a.tenantId, sql`DELETE FROM customer_clinical_profiles`))).toBe(
      '42501',
    );
  });

  it.each(['storage_key', 'kind', 'customer_id'] as const)(
    'refuses photo UPDATE of %s',
    async (column) => {
      const a = await fixture();
      await asApp(a.tenantId, insertPhoto(a));
      expect(
        await sqlState(
          asApp(
            a.tenantId,
            sql`UPDATE customer_clinical_photos
              SET ${sql.identifier(column)} = ${sql.identifier(column)}`,
          ),
        ),
      ).toBe('42501');
    },
  );

  it('permits photo DELETE', async () => {
    const a = await fixture();
    const photoId = uuidv7();
    await asApp(a.tenantId, insertPhoto(a, photoId));
    const result = await asApp(
      a.tenantId,
      sql`DELETE FROM customer_clinical_photos WHERE id = ${photoId}`,
    );
    expect(result.rowCount).toBe(1);
  });

  it.each(tables)(
    '%s hides A from B, rejects wrong tenant and cross-tenant customer',
    async (table) => {
      const a = await fixture();
      const b = await fixture();
      await asApp(a.tenantId, insertRow(table, a));
      await asApp(b.tenantId, insertRow(table, b));
      const rows = await asApp(b.tenantId, sql`SELECT * FROM ${sql.identifier(table)}`);
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]).toMatchObject({ tenant_id: b.tenantId });
      expect(await sqlState(asApp(b.tenantId, insertRow(table, a)))).toBe('42501');
      expect(
        await sqlState(asApp(b.tenantId, insertRow(table, { ...b, customerId: a.customerId }))),
      ).toBe('23503');
    },
  );

  it('B cannot DELETE a photo of A', async () => {
    const a = await fixture();
    const b = await fixture();
    const photoId = uuidv7();
    await asApp(a.tenantId, insertPhoto(a, photoId));
    const result = await asApp(
      b.tenantId,
      sql`DELETE FROM customer_clinical_photos WHERE id = ${photoId}`,
    );
    expect(result.rowCount).toBe(0);
    const still = await asApp(
      a.tenantId,
      sql`SELECT id FROM customer_clinical_photos WHERE id = ${photoId}`,
    );
    expect(still.rows).toHaveLength(1);
  });

  it.each(tables)('%s fails closed without tenant context', async (table) => {
    const a = await fixture();
    await asApp(a.tenantId, insertRow(table, a));
    const error = await failureOf(() =>
      onFreshConnection((q) => q(`SELECT * FROM public.${table}`)),
    );
    expect(errorSqlState(error)).toBe('42704');
  });

  it.each(tables)('%s denies platform, gateway and relay reads', async (table) => {
    const a = await fixture();
    await asApp(a.tenantId, insertRow(table, a));
    const read = sql`SELECT 1 FROM public.${sql.identifier(table)}`;
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(read)))).toBe('42501');
    // Without tenant context, planning the PUBLIC RLS policy can fail with 42704
    // before the ACL check (as in consents-clinical-notes.test.ts). Both deny access.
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
