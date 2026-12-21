// S28-02a: image_key of services and products (migration 0122) as the real spa_app, the other roles
// and RLS. The owner-side catalog and ACL are in catalog-images.test.sql.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { onGatewayConnection, onRelayConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const TABLES = ['services', 'products'] as const;
type Table = (typeof TABLES)[number];

async function world() {
  const tenantId = await createTestTenant(`Catalog images ${uuidv7()}`);
  const [userId, serviceId, productId] = Array.from({ length: 3 }, () => uuidv7()) as [
    string,
    string,
    string,
  ];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Manager', ${`${userId}@example.test`}, 'active')`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES (${serviceId}, ${tenantId}, 'Service', 30)`);
    await tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
      VALUES (${productId}, ${tenantId}, 'SP01', 'Serum', 'retail', 'chai', ${userId})`);
  });
  return { tenantId, userId, ids: { services: serviceId, products: productId } };
}
type World = Awaited<ReturnType<typeof world>>;
const exec = (w: World, query: SQL) =>
  withTenant(w.tenantId, async (tx) => (await tx.execute(query)).rows);
const set = (table: Table, key: string | null, id: string) =>
  sql`UPDATE ${sql.identifier(table)} SET image_key = ${key} WHERE id = ${id} RETURNING image_key`;

describe.each(TABLES)('S28-02a %s.image_key', (table) => {
  it('starts NULL and lets spa_app set, replace and clear a tenant key', async () => {
    const w = await world();
    const id = w.ids[table];
    const read = sql`SELECT image_key FROM ${sql.identifier(table)} WHERE id = ${id}`;
    expect(await exec(w, read)).toEqual([{ image_key: null }]);
    for (const ext of ['png', 'jpg', 'webp']) {
      const key = `tenants/${w.tenantId}/portal/${uuidv7()}.${ext}`;
      expect(await exec(w, set(table, key, id))).toEqual([{ image_key: key }]);
    }
    expect(await exec(w, set(table, null, id))).toEqual([{ image_key: null }]);
  });

  it.each<[string, (tenantId: string) => string]>([
    ['another tenant prefix', () => `tenants/${uuidv7()}/portal/${uuidv7()}.png`],
    ['a bad extension', (t) => `tenants/${t}/portal/${uuidv7()}.gif`],
    ['an uploads key', (t) => `tenants/${t}/portal/uploads/${uuidv7()}.png`],
    ['a short name', (t) => `tenants/${t}/portal/abc.png`],
    ['a trailing path', (t) => `tenants/${t}/portal/${uuidv7()}.png/x`],
  ])('refuses %s with a CHECK violation', async (_name, key) => {
    const w = await world();
    expect(await sqlState(exec(w, set(table, key(w.tenantId), w.ids[table])))).toBe('23514');
  });

  it("does not see or update another tenant's row", async () => {
    const [a, b] = [await world(), await world()];
    const key = `tenants/${a.tenantId}/portal/${uuidv7()}.png`;
    expect(await exec(a, set(table, key, b.ids[table]))).toEqual([]);
    expect(
      await exec(b, sql`SELECT image_key FROM ${sql.identifier(table)} WHERE id = ${b.ids[table]}`),
    ).toEqual([{ image_key: null }]);
  });

  it('refuses the platform, gateway and relay roles', async () => {
    const w = await world();
    const key = `tenants/${w.tenantId}/portal/${uuidv7()}.png`;
    const update = sql`UPDATE ${sql.identifier(table)} SET image_key = ${key} WHERE id = ${w.ids[table]}`;
    expect(await sqlState(withPlatformTenant(w.tenantId, (tx) => tx.execute(update)))).toBe(
      '42501',
    );
    const text = `UPDATE ${table} SET image_key = $1 WHERE id = $2`;
    const gateway = onGatewayConnection(async (query) => {
      await query('BEGIN');
      try {
        await query("SELECT set_config('app.tenant_id', $1, true)", [w.tenantId]);
        return await query(text, [key, w.ids[table]]);
      } finally {
        await query('ROLLBACK');
      }
    });
    expect(await sqlState(gateway)).toBe('42501');
    const relay = onRelayConnection(async (query) => {
      await query('BEGIN');
      try {
        await query("SELECT set_config('app.tenant_id', $1, true)", [w.tenantId]);
        return await query(text, [key, w.ids[table]]);
      } finally {
        await query('ROLLBACK');
      }
    });
    expect(await sqlState(relay)).toBe('42501');
  });
});
