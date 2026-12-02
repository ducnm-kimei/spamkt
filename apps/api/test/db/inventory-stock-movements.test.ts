// S8-04b runtime probes for stock_movements as spa_app under withTenant.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { sqlState } from '../support/db.js';

afterAll(closeDatabase);

describe('S8-04b stock movements as spa_app', () => {
  it('inserts under tenant RLS and refuses mutation, server timestamps, and cross-tenant reads', async () => {
    const tenantA = await createTestTenant('Stock movements A');
    const tenantB = await createTestTenant('Stock movements B');
    const userA = uuidv7();
    const productA = uuidv7();
    const productLock = uuidv7();
    const warehouseA = uuidv7();
    const documentA = uuidv7();
    const movementA = uuidv7();

    await withTenant(tenantA, async (tx) => {
      await tx.execute(sql`INSERT INTO users (id,tenant_id,full_name,email)
        VALUES (${userA},${tenantA},'Owner',${`stock-movement-${userA}@example.test`})`);
      await tx.execute(sql`INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
        VALUES (${productA},${tenantA},'SM01','Serum','consumable','ml',${userA}),
               (${productLock},${tenantA},'SM02','Lock test','consumable','ml',${userA})`);
      await tx.execute(sql`INSERT INTO warehouses (id,tenant_id,name)
        VALUES (${warehouseA},${tenantA},'Main warehouse')`);
      await tx.execute(sql`INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by)
        VALUES (${documentA},${tenantA},'PN-20300107-0001','receipt','manual',${warehouseA},'user',${userA})`);
      await tx.execute(sql`INSERT INTO stock_movements
        (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,created_by)
        VALUES (${movementA},${tenantA},${documentA},1,${warehouseA},${productA},'receipt','manual',1,'ml',1,1,${userA})`);
    });

    expect(
      await sqlState(
        withTenant(tenantA, (tx) =>
          tx.execute(sql`UPDATE stock_movements SET lot_code = 'changed' WHERE id = ${movementA}`),
        ),
      ),
    ).toBe('42501');
    expect(
      await sqlState(
        withTenant(tenantA, (tx) =>
          tx.execute(sql`DELETE FROM stock_movements WHERE id = ${movementA}`),
        ),
      ),
    ).toBe('42501');
    expect(
      await sqlState(withTenant(tenantA, (tx) => tx.execute(sql`TRUNCATE stock_movements`))),
    ).toBe('42501');
    expect(
      await sqlState(
        withTenant(tenantA, (tx) =>
          tx.execute(sql`INSERT INTO stock_movements
            (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,created_by,created_at)
            VALUES (${uuidv7()},${tenantA},${documentA},2,${warehouseA},${productA},'receipt','manual',1,'ml',1,1,${userA},now())`),
        ),
      ),
    ).toBe('42501');

    const invisible = await withTenant(tenantB, (tx) =>
      tx.execute(sql`SELECT id FROM stock_movements WHERE id = ${movementA}`),
    );
    expect(invisible.rows).toHaveLength(0);

    let insertedMovement!: () => void;
    const inserted = new Promise<void>((resolve) => {
      insertedMovement = resolve;
    });
    let releaseMovement!: () => void;
    const holdTransaction = new Promise<void>((resolve) => {
      releaseMovement = resolve;
    });
    const insertTransaction = withTenant(tenantA, async (tx) => {
      await tx.execute(sql`INSERT INTO stock_movements
        (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,created_by)
        VALUES (${uuidv7()},${tenantA},${documentA},2,${warehouseA},${productLock},'receipt','manual',1,'ml',1,1,${userA})`);
      insertedMovement();
      await holdTransaction;
    });
    await inserted;

    let updaterStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      updaterStarted = resolve;
    });
    const updateTransaction = withTenant(tenantA, async (tx) => {
      updaterStarted();
      await tx.execute(sql`UPDATE products SET base_unit = 'g' WHERE id = ${productLock}`);
    });
    await started;
    const finishedBeforeInsertCommit = await Promise.race([
      updateTransaction.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 75)),
    ]);
    releaseMovement();
    await insertTransaction;
    expect(finishedBeforeInsertCommit).toBe(false);
    expect(await sqlState(updateTransaction)).toBe('23514');
  });
});
