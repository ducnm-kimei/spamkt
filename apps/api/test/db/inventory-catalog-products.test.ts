// S8-03a runtime probes for products, product_units and suppliers (migration 0079) as spa_app.
// The owner-side catalog checks stay in inventory-catalog-products.test.sql (spa_migrator cannot
// SET ROLE spa_app); the probe body is inventory-catalog-products.runtime.sql, run here in one
// transaction through withTenant. It raises on any failed expectation; the transaction is rolled
// back by the sentinel below so nothing persists.
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const RUNTIME = readFileSync(
  new URL('./inventory-catalog-products.runtime.sql', import.meta.url),
  'utf8',
);

class Rollback extends Error {}

describe('S8-03a inventory catalog as spa_app', () => {
  it('enforces isolation, constraints and grants', async () => {
    const tenantA = await createTestTenant('Inventory A');
    const tenantB = await createTestTenant('Inventory B');
    const userA = uuidv7();
    const userB = uuidv7();
    const productA = uuidv7();
    const productA2 = uuidv7();
    const productB = uuidv7();

    await withTenant(tenantB, async (tx) => {
      await tx.execute(sql`INSERT INTO users (id,tenant_id,full_name,email)
        VALUES (${userB},${tenantB},'Other',${`inv-b-${userB}@example.test`})`);
      await tx.execute(sql`INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
        VALUES (${productB},${tenantB},'SP01','Other serum','retail','chai',${userB})`);
    });

    const outcome = await withTenant(tenantA, async (tx) => {
      await tx.execute(sql`INSERT INTO users (id,tenant_id,full_name,email)
        VALUES (${userA},${tenantA},'Owner',${`inv-a-${userA}@example.test`})`);
      await tx.execute(sql`INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
        VALUES (${productA},${tenantA},'SP01','Serum','retail','chai',${userA}),
               (${productA2},${tenantA},'SP02','Mask','consumable','hop',${userA})`);
      await tx.execute(sql`INSERT INTO product_units (id,tenant_id,product_id,name,factor)
        VALUES (${uuidv7()},${tenantA},${productA},'Hop',1)`);
      await tx.execute(sql`INSERT INTO suppliers (id,tenant_id,name,phone_e164)
        VALUES (${uuidv7()},${tenantA},'Supplier','+84912345678')`);
      const settings: [string, string][] = [
        ['app.test_tenant_a', tenantA],
        ['app.test_tenant_b', tenantB],
        ['app.test_user_a', userA],
        ['app.test_user_b', userB],
        ['app.test_product_a', productA],
        ['app.test_product_a2', productA2],
        ['app.test_product_b', productB],
      ];
      for (const [k, v] of settings) await tx.execute(sql`SELECT set_config(${k}, ${v}, true)`);
      await tx.execute(sql.raw(RUNTIME));
      throw new Rollback();
    }).catch((e: unknown) => e);

    expect(outcome).toBeInstanceOf(Rollback);
  });
});
