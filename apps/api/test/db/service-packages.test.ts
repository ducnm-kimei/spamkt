// S13-08a: real spa_app and RLS on service_packages, service_package_items, portal_packages and
// service_package_imports (migration 0111).
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { onGatewayConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const TABLES = [
  'service_packages',
  'service_package_items',
  'portal_packages',
  'service_package_imports',
] as const;

/** A tenant with a user, a service and a package (one line) that has a portal row and one import. */
async function world() {
  const tenantId = await createTestTenant(`Package catalogue ${uuidv7()}`);
  const [userId, serviceId, packageId, itemId, importId] = Array.from({ length: 5 }, () =>
    uuidv7(),
  ) as [string, string, string, string, string];
  const fileKey = `tenants/${tenantId}/package-imports/${uuidv7()}.xlsx`;
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Manager', ${`${userId}@example.test`}, 'active')`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES (${serviceId}, ${tenantId}, 'Service', 30)`);
    await tx.execute(sql`INSERT INTO service_packages
      (id, tenant_id, name, description, reference_price_vnd, sort_order, created_by, updated_by)
      VALUES (${packageId}, ${tenantId}, 'Package', 'Description', 500000, 1, ${userId}, ${userId})`);
    await tx.execute(sql`INSERT INTO service_package_items
      (id, tenant_id, package_id, service_id, sessions_included)
      VALUES (${itemId}, ${tenantId}, ${packageId}, ${serviceId}, 5)`);
    await tx.execute(sql`INSERT INTO portal_packages (tenant_id, package_id, updated_by)
      VALUES (${tenantId}, ${packageId}, ${userId})`);
    await tx.execute(sql`INSERT INTO service_package_imports
      (id, tenant_id, created_by, file_key, file_bytes, row_count, preview_valid, preview_duplicate,
       preview_invalid, errors, file_expires_at)
      VALUES (${importId}, ${tenantId}, ${userId}, ${fileKey}, 1000, 3, 2, 1, 0, '[]'::jsonb,
        now() + interval '7 days')`);
  });
  return { tenantId, userId, serviceId, packageId, itemId, importId, fileKey };
}
type World = Awaited<ReturnType<typeof world>>;
const exec = (w: World, query: SQL) =>
  withTenant(w.tenantId, async (tx) => (await tx.execute(query)).rows);

describe('S13-08a service package catalogue', () => {
  it('lets spa_app update the package columns, archive and restore', async () => {
    const w = await world();
    const imageKey = `tenants/${w.tenantId}/portal/${uuidv7()}.png`;
    expect(
      await exec(
        w,
        sql`UPDATE service_packages SET name = 'Renamed', image_key = ${imageKey}, sort_order = 2,
          version = version + 1, updated_by = ${w.userId}, updated_at = now()
          WHERE id = ${w.packageId} RETURNING name, version`,
      ),
    ).toEqual([{ name: 'Renamed', version: 2 }]);
    expect(
      await exec(
        w,
        sql`UPDATE service_packages SET status = 'archived', archived_at = now()
          WHERE id = ${w.packageId} RETURNING status`,
      ),
    ).toEqual([{ status: 'archived' }]);
    expect(
      await exec(
        w,
        sql`UPDATE service_packages SET status = 'active', archived_at = NULL, version = version + 1
          WHERE id = ${w.packageId} RETURNING status`,
      ),
    ).toEqual([{ status: 'active' }]);
  });

  it('lets spa_app replace the lines of an active package and keeps archived ones frozen', async () => {
    const w = await world();
    const second = uuidv7();
    await withTenant(w.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
        VALUES (${second}, ${w.tenantId}, 'Second', 30)`);
    });
    expect(
      await exec(
        w,
        sql`DELETE FROM service_package_items WHERE package_id = ${w.packageId} RETURNING id`,
      ),
    ).toEqual([{ id: w.itemId }]);
    await exec(
      w,
      sql`INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
        VALUES (${uuidv7()}, ${w.tenantId}, ${w.packageId}, ${second}, 2)`,
    );
    await exec(
      w,
      sql`UPDATE service_packages SET status = 'archived', archived_at = now()
        WHERE id = ${w.packageId}`,
    );
    expect(
      await sqlState(
        exec(w, sql`DELETE FROM service_package_items WHERE package_id = ${w.packageId}`),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        exec(w, sql`UPDATE service_packages SET name = 'Late' WHERE id = ${w.packageId}`),
      ),
    ).toBe('23514');
  });

  it('lets spa_app publish a package and update the import state', async () => {
    const w = await world();
    expect(
      await exec(
        w,
        sql`UPDATE portal_packages SET published = true, public_description = 'Public', version = 2,
          updated_by = ${w.userId}, updated_at = now() WHERE package_id = ${w.packageId}
          RETURNING published`,
      ),
    ).toEqual([{ published: true }]);
    expect(
      await exec(
        w,
        sql`UPDATE service_package_imports SET status = 'running', confirmed_by = ${w.userId},
          confirmed_at = now(), version = 2, updated_at = now() WHERE id = ${w.importId}
          RETURNING status`,
      ),
    ).toEqual([{ status: 'running' }]);
  });

  it.each<[string, (w: World) => SQL]>([
    [
      'INSERT naming status',
      (w) => sql`INSERT INTO service_packages
        (id, tenant_id, name, created_by, updated_by, status)
        VALUES (${uuidv7()}, ${w.tenantId}, 'P', ${w.userId}, ${w.userId}, 'active')`,
    ],
    [
      'INSERT naming image_key',
      (w) => sql`INSERT INTO service_packages
        (id, tenant_id, name, created_by, updated_by, image_key)
        VALUES (${uuidv7()}, ${w.tenantId}, 'P', ${w.userId}, ${w.userId},
          ${`tenants/${w.tenantId}/portal/${uuidv7()}.png`})`,
    ],
    ['UPDATE created_by', (w) => sql`UPDATE service_packages SET created_by = ${w.userId}`],
    ['UPDATE tenant_id', (w) => sql`UPDATE service_packages SET tenant_id = ${w.tenantId}`],
    ['DELETE packages', () => sql`DELETE FROM service_packages`],
    ['TRUNCATE packages', () => sql`TRUNCATE service_packages`],
    [
      'UPDATE line service',
      (w) => sql`UPDATE service_package_items SET service_id = ${w.serviceId}`,
    ],
    ['TRUNCATE lines', () => sql`TRUNCATE service_package_items`],
    [
      'UPDATE portal package id',
      (w) => sql`UPDATE portal_packages SET package_id = ${w.packageId}`,
    ],
    ['DELETE portal rows', () => sql`DELETE FROM portal_packages`],
    ['DELETE imports', () => sql`DELETE FROM service_package_imports`],
    [
      'UPDATE import file key',
      (w) => sql`UPDATE service_package_imports SET file_key = ${w.fileKey}`,
    ],
    [
      'UPDATE import creator',
      (w) => sql`UPDATE service_package_imports SET created_by = ${w.userId}`,
    ],
    ['TRUNCATE imports', () => sql`TRUNCATE service_package_imports`],
  ])('refuses %s', async (_name, query) => {
    const w = await world();
    expect(await sqlState(exec(w, query(w)))).toBe('42501');
  });

  it.each<[string, (other: World) => SQL]>([
    [
      'package',
      (o) => sql`INSERT INTO service_packages (id, tenant_id, name, created_by, updated_by)
        VALUES (${uuidv7()}, ${o.tenantId}, 'P', ${o.userId}, ${o.userId})`,
    ],
    [
      'line',
      (o) => sql`INSERT INTO service_package_items
        (id, tenant_id, package_id, service_id, sessions_included)
        VALUES (${uuidv7()}, ${o.tenantId}, ${o.packageId}, ${o.serviceId}, 1)`,
    ],
    [
      'portal row',
      (o) => sql`INSERT INTO portal_packages (tenant_id, package_id, updated_by)
        VALUES (${o.tenantId}, ${o.packageId}, ${o.userId})`,
    ],
    [
      'import',
      (o) => sql`INSERT INTO service_package_imports
        (id, tenant_id, created_by, file_key, file_bytes, row_count, preview_valid,
         preview_duplicate, preview_invalid, errors, file_expires_at)
        VALUES (${uuidv7()}, ${o.tenantId}, ${o.userId}, ${o.fileKey}, 1, 1, 1, 0, 0, '[]'::jsonb,
          now() + interval '1 day')`,
    ],
  ])("refuses a %s carrying another tenant's id", async (_name, query) => {
    const [a, b] = [await world(), await world()];
    expect(await sqlState(exec(a, query(b)))).toBe('42501');
  });

  it("refuses a customer package pointing at another tenant's catalogue package", async () => {
    const [a, b] = [await world(), await world()];
    const customerId = uuidv7();
    const customerPackageId = uuidv7();
    await withTenant(a.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
        VALUES (${customerId}, ${a.tenantId}, 'manual')`);
      await tx.execute(sql`INSERT INTO customer_packages
        (id, tenant_id, customer_id, title, catalog_package_id, created_by)
        VALUES (${customerPackageId}, ${a.tenantId}, ${customerId}, 'Own', ${a.packageId}, ${a.userId})`);
    });
    expect(
      await sqlState(
        exec(
          a,
          sql`UPDATE customer_packages SET catalog_package_id = ${b.packageId}
            WHERE id = ${customerPackageId}`,
        ),
      ),
    ).toBe('23503');
  });

  it.each(TABLES)('isolates %s by tenant and refuses a read without a tenant', async (table) => {
    const a = await world();
    await world();
    const bare = await createTestTenant(`Package catalogue empty ${uuidv7()}`);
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
