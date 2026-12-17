// S13-01a: real spa_app and RLS on customer_packages, customer_package_items and
// customer_package_usages.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { onGatewayConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const TABLES = ['customer_packages', 'customer_package_items', 'customer_package_usages'] as const;

/** A tenant with a user, customer, service and one package (2 sessions) with one usage. */
async function world() {
  const tenantId = await createTestTenant(`Packages ${uuidv7()}`);
  const [userId, customerId, serviceId, packageId, itemId, usageId] = Array.from(
    { length: 6 },
    () => uuidv7(),
  ) as [string, string, string, string, string, string];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Sale', ${`${userId}@example.test`}, 'active')`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${customerId}, ${tenantId}, 'manual')`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES (${serviceId}, ${tenantId}, 'Service', 30)`);
    await tx.execute(sql`INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by)
      VALUES (${packageId}, ${tenantId}, ${customerId}, 'Package', ${userId})`);
    await tx.execute(sql`INSERT INTO customer_package_items
      (id, tenant_id, package_id, service_id, sessions_included)
      VALUES (${itemId}, ${tenantId}, ${packageId}, ${serviceId}, 2)`);
    await tx.execute(sql`INSERT INTO customer_package_usages
      (id, tenant_id, package_id, package_item_id, kind, reason, actor_user_id)
      VALUES (${usageId}, ${tenantId}, ${packageId}, ${itemId}, 'manual_use', 'Used', ${userId})`);
  });
  return { tenantId, userId, customerId, serviceId, packageId, itemId, usageId };
}
type World = Awaited<ReturnType<typeof world>>;
const exec = (w: World, query: SQL) =>
  withTenant(w.tenantId, async (tx) => (await tx.execute(query)).rows);

describe('S13-01a customer packages', () => {
  it('lets spa_app update the package state columns', async () => {
    const w = await world();
    expect(
      await exec(
        w,
        sql`UPDATE customer_packages SET status = 'cancelled', cancel_reason = 'Synthetic reason',
          version = version + 1, updated_at = now() WHERE id = ${w.packageId}
          RETURNING status, version`,
      ),
    ).toEqual([{ status: 'cancelled', version: 2 }]);
  });

  it.each<[string, (w: World) => SQL]>([
    ['UPDATE customer_id', (w) => sql`UPDATE customer_packages SET customer_id = ${w.customerId}`],
    [
      'INSERT naming status',
      (w) => sql`INSERT INTO customer_packages
        (id, tenant_id, customer_id, title, created_by, status)
        VALUES (${uuidv7()}, ${w.tenantId}, ${w.customerId}, 'P', ${w.userId}, 'active')`,
    ],
    ['DELETE packages', () => sql`DELETE FROM customer_packages`],
    [
      'UPDATE line service',
      (w) => sql`UPDATE customer_package_items SET service_id = ${w.serviceId}`,
    ],
    [
      'INSERT naming usage created_at',
      (w) => sql`INSERT INTO customer_package_usages
        (id, tenant_id, package_id, package_item_id, kind, reason, actor_user_id, created_at)
        VALUES (${uuidv7()}, ${w.tenantId}, ${w.packageId}, ${w.itemId}, 'manual_use', 'x',
          ${w.userId}, now())`,
    ],
    ['UPDATE usages', () => sql`UPDATE customer_package_usages SET reason = 'x'`],
    ['DELETE usages', () => sql`DELETE FROM customer_package_usages`],
    ['TRUNCATE usages', () => sql`TRUNCATE customer_package_usages`],
  ])('refuses %s', async (_name, query) => {
    const w = await world();
    expect(await sqlState(exec(w, query(w)))).toBe('42501');
  });

  it.each<[string, (other: World) => SQL]>([
    [
      'package',
      (o) => sql`INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by)
        VALUES (${uuidv7()}, ${o.tenantId}, ${o.customerId}, 'P', ${o.userId})`,
    ],
    [
      'item',
      (o) => sql`INSERT INTO customer_package_items
        (id, tenant_id, package_id, service_id, sessions_included)
        VALUES (${uuidv7()}, ${o.tenantId}, ${o.packageId}, ${o.serviceId}, 1)`,
    ],
    [
      'usage',
      (o) => sql`INSERT INTO customer_package_usages
        (id, tenant_id, package_id, package_item_id, kind, reason, actor_user_id)
        VALUES (${uuidv7()}, ${o.tenantId}, ${o.packageId}, ${o.itemId}, 'manual_use', 'x',
          ${o.userId})`,
    ],
  ])("refuses an %s carrying another tenant's id", async (_name, query) => {
    const [a, b] = [await world(), await world()];
    expect(await sqlState(exec(a, query(b)))).toBe('42501');
  });

  it.each(TABLES)('isolates %s by tenant and refuses a read without a tenant', async (table) => {
    const a = await world();
    const bare = await createTestTenant(`Packages empty ${uuidv7()}`);
    const read = sql`SELECT * FROM ${sql.identifier(table)}`;
    expect(await exec(a, read)).toHaveLength(1);
    expect(await withTenant(bare, async (tx) => (await tx.execute(read)).rows)).toEqual([]);
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(read)))).toBe('42501');
    const gatewayRead = onGatewayConnection(async (query) => {
      await query('BEGIN');
      try {
        await query("SELECT set_config('app.tenant_id', $1, true)", [a.tenantId]);
        return await query(`SELECT * FROM ${table}`);
      } finally {
        await query('ROLLBACK');
      }
    });
    expect(await sqlState(gatewayRead)).toBe('42501');
  });
});
