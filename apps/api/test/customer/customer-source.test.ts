// S15-22b, migration 0101. Real spa_app, RLS and the source_guard trigger; synthetic data only.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { promoteZaloSyncSource } from '../../src/modules/customer/customer-source.js';
import { closeDatabase, sqlStateOf, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

type Row = { source: string; updated_at: string; version: number; merged_into_id: string | null };

async function insertCustomer(tenantId: string, source: string): Promise<string> {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${id}, ${tenantId}, ${source})`),
  );
  return id;
}
async function read(tenantId: string, id: string): Promise<Row> {
  return withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<Row>(sql`SELECT source, updated_at, version, merged_into_id
          FROM customers WHERE id = ${id}`)
      ).rows[0]!,
  );
}
const promote = (tenantId: string, id: string, to: 'zalo' | 'booking') =>
  withTenant(tenantId, (tx) => promoteZaloSyncSource(tx, id, to));
async function merge(tenantId: string, from: string, into: string) {
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`UPDATE customers SET merged_into_id = ${into}, merged_at = now()
      WHERE id = ${from}`),
  );
}
async function rejected(tenantId: string, statement: ReturnType<typeof sql>) {
  const error = await withTenant(tenantId, (tx) => tx.execute(statement)).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).not.toBeNull();
  return sqlStateOf(error);
}

describe('promoteZaloSyncSource (S15-22b)', () => {
  it.each(['zalo', 'booking'] as const)(
    'moves a zalo_sync customer to %s without a version bump, then does nothing',
    async (to) => {
      const tenantId = await createTestTenant(`Source ${uuidv7()}`);
      const id = await insertCustomer(tenantId, 'zalo_sync');
      const before = await read(tenantId, id);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await promote(tenantId, id, to)).toBe(true);
      const after = await read(tenantId, id);
      expect(after.source).toBe(to);
      expect(after.version).toBe(before.version);
      expect(new Date(after.updated_at).getTime()).toBeGreaterThan(
        new Date(before.updated_at).getTime(),
      );
      expect(await promote(tenantId, id, to)).toBe(false);
      expect(await promote(tenantId, id, to === 'zalo' ? 'booking' : 'zalo')).toBe(false);
      expect((await read(tenantId, id)).source).toBe(to);
    },
  );

  it.each(['zalo', 'manual', 'booking', 'import'])('never overwrites %s', async (source) => {
    const tenantId = await createTestTenant(`Source ${uuidv7()}`);
    const id = await insertCustomer(tenantId, source);
    const before = await read(tenantId, id);
    expect(await promote(tenantId, id, 'zalo')).toBe(false);
    expect(await promote(tenantId, id, 'booking')).toBe(false);
    expect(await read(tenantId, id)).toEqual(before);
  });

  it('promotes the merge target of a merged customer and leaves the merged row alone', async () => {
    const tenantId = await createTestTenant(`Source ${uuidv7()}`);
    const target = await insertCustomer(tenantId, 'zalo_sync');
    const merged = await insertCustomer(tenantId, 'zalo_sync');
    await merge(tenantId, merged, target);
    expect(await promote(tenantId, merged, 'zalo')).toBe(true);
    expect((await read(tenantId, target)).source).toBe('zalo');
    expect((await read(tenantId, merged)).source).toBe('zalo_sync');
  });

  it('changes nothing when the merge target has another source', async () => {
    const tenantId = await createTestTenant(`Source ${uuidv7()}`);
    const target = await insertCustomer(tenantId, 'manual');
    const merged = await insertCustomer(tenantId, 'zalo_sync');
    await merge(tenantId, merged, target);
    expect(await promote(tenantId, merged, 'booking')).toBe(false);
    expect((await read(tenantId, target)).source).toBe('manual');
    expect((await read(tenantId, merged)).source).toBe('zalo_sync');
  });

  it("does not see another tenant's customer", async () => {
    const tenantA = await createTestTenant(`Source A ${uuidv7()}`);
    const tenantB = await createTestTenant(`Source B ${uuidv7()}`);
    const foreign = await insertCustomer(tenantB, 'zalo_sync');
    expect(await promote(tenantA, foreign, 'zalo')).toBe(false);
    expect((await read(tenantB, foreign)).source).toBe('zalo_sync');
  });

  it('rejects any other raw source change with 23514, not 42501', async () => {
    const tenantId = await createTestTenant(`Source ${uuidv7()}`);
    const zalo = await insertCustomer(tenantId, 'zalo');
    const sync = await insertCustomer(tenantId, 'zalo_sync');
    expect(
      await rejected(tenantId, sql`UPDATE customers SET source = 'zalo_sync' WHERE id = ${zalo}`),
    ).toBe('23514');
    expect(
      await rejected(tenantId, sql`UPDATE customers SET source = 'manual' WHERE id = ${sync}`),
    ).toBe('23514');
    expect((await read(tenantId, zalo)).source).toBe('zalo');
    expect((await read(tenantId, sync)).source).toBe('zalo_sync');
  });
});
