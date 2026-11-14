// S4-02a, migration 0052: services, branch_services and resources under real spa_app grants and
// FORCE RLS.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branchServices, branches, resources, services } from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { onFreshConnection, sqlState } from '../support/db.js';

const TABLES = ['services', 'branch_services', 'resources'] as const;
type Table = (typeof TABLES)[number];

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));

async function fixture() {
  const tenantId = await createTestTenant('Booking config');
  const branchId = uuidv7();
  const serviceId = uuidv7();
  const resourceId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx
      .insert(services)
      .values({ id: serviceId, tenantId, name: 'Massage', durationMinutes: 60 });
    await tx.insert(branchServices).values({ tenantId, branchId, serviceId });
    await tx
      .insert(resources)
      .values({ id: resourceId, tenantId, branchId, name: 'Room 1', kind: 'room' });
  });
  return { tenantId, branchId, serviceId, resourceId };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const count = async (tenantId: string, table: Table, ownerTenant: string) => {
  const result = await asApp(
    tenantId,
    sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE tenant_id = ${ownerTenant}`,
  );
  return (result.rows[0] as { n: number }).n;
};

// One new row per table for tenant `f`, whatever the current context.
const inserts = (f: Fixture): Record<Table, SQL> => ({
  services: sql`INSERT INTO services (id,tenant_id,name,duration_minutes)
    VALUES (${uuidv7()},${f.tenantId},'Other',30)`,
  branch_services: sql`INSERT INTO branch_services (tenant_id,branch_id,service_id,enabled)
    VALUES (${f.tenantId},${f.branchId},${f.serviceId},false)`,
  resources: sql`INSERT INTO resources (id,tenant_id,branch_id,name,kind)
    VALUES (${uuidv7()},${f.tenantId},${f.branchId},'Room 2','bed')`,
});

afterAll(closeDatabase);

describe('booking configuration tables as spa_app', () => {
  it('rows of tenant A are visible in A and hidden from tenant B, in every table', async () => {
    const a = await fixture();
    const b = await fixture();
    for (const table of TABLES) {
      expect(await count(a.tenantId, table, a.tenantId), table).toBe(1);
      expect(await count(b.tenantId, table, a.tenantId), table).toBe(0);
    }
  });

  it('tenant B updates no row of tenant A', async () => {
    const a = await fixture();
    const b = await fixture();
    const writes = [
      sql`UPDATE services SET name = 'Hijack' WHERE tenant_id = ${a.tenantId}`,
      sql`UPDATE branch_services SET enabled = false WHERE tenant_id = ${a.tenantId}`,
      sql`UPDATE resources SET name = 'Hijack' WHERE tenant_id = ${a.tenantId}`,
    ];
    for (const write of writes) expect((await asApp(b.tenantId, write)).rowCount).toBe(0);
    const [kept] = await withTenant(a.tenantId, (tx) =>
      tx.select({ name: services.name }).from(services),
    );
    expect(kept?.name).toBe('Massage');
  });

  it.each(TABLES)('rejects an INSERT into %s for another tenant (42501)', async (table) => {
    const a = await fixture();
    const b = await fixture();
    expect(await sqlState(asApp(b.tenantId, inserts(a)[table]))).toBe('42501');
  });

  it.each(TABLES)('cannot DELETE from %s (42501; archive or disable instead)', async (table) => {
    const a = await fixture();
    const remove = sql`DELETE FROM ${sql.identifier(table)}`;
    expect(await sqlState(asApp(a.tenantId, remove))).toBe('42501');
    expect(await count(a.tenantId, table, a.tenantId)).toBe(1);
  });

  it.each([
    ['services.tenant_id', sql`UPDATE services SET tenant_id = tenant_id`],
    ['services.id', sql`UPDATE services SET id = id`],
    ['branch_services.service_id', sql`UPDATE branch_services SET service_id = service_id`],
    ['branch_services.branch_id', sql`UPDATE branch_services SET branch_id = branch_id`],
    ['resources.branch_id', sql`UPDATE resources SET branch_id = branch_id`],
    ['resources.tenant_id', sql`UPDATE resources SET tenant_id = tenant_id`],
  ] as const)('cannot UPDATE %s (no column grant)', async (_column, statement) => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, statement))).toBe('42501');
  });

  it('updates the granted columns', async () => {
    const a = await fixture();
    const updates = [
      sql`UPDATE services SET name = 'Massage 2', category = 'Body', description = 'Relax',
        duration_minutes = 90, cleanup_minutes = 15, price_vnd = 300000, requires_doctor = true,
        resource_kind = 'bed', sort_order = 2, status = 'archived', archived_at = now(),
        updated_at = now()`,
      sql`UPDATE branch_services SET enabled = false, duration_minutes = 90, cleanup_minutes = 10,
        updated_at = now()`,
      sql`UPDATE resources SET name = 'Room A', kind = 'bed', capacity = 2, status = 'archived',
        archived_at = now(), updated_at = now()`,
    ];
    for (const update of updates) expect((await asApp(a.tenantId, update)).rowCount).toBe(1);
  });

  it('rejects a branch or service of another tenant (composite FK, 23503)', async () => {
    const a = await fixture();
    const b = await fixture();
    const foreignBranch = sql`INSERT INTO branch_services (tenant_id,branch_id,service_id)
      VALUES (${b.tenantId},${a.branchId},${b.serviceId})`;
    expect(await sqlState(asApp(b.tenantId, foreignBranch))).toBe('23503');
    const foreignService = sql`INSERT INTO branch_services (tenant_id,branch_id,service_id)
      VALUES (${b.tenantId},${b.branchId},${a.serviceId})`;
    expect(await sqlState(asApp(b.tenantId, foreignService))).toBe('23503');
    const foreignResource = sql`INSERT INTO resources (id,tenant_id,branch_id,name,kind)
      VALUES (${uuidv7()},${b.tenantId},${a.branchId},'Room 9','room')`;
    expect(await sqlState(asApp(b.tenantId, foreignResource))).toBe('23503');
  });

  it.each(TABLES)(
    'fails without tenant context on %s (fresh spa_app connection)',
    async (table) => {
      // 42704: unrecognized configuration parameter "app.tenant_id".
      const state = sqlState(onFreshConnection((q) => q(`SELECT count(*) FROM ${table}`)));
      expect(await state).toBe('42704');
    },
  );

  it.each(TABLES)('cannot TRUNCATE %s (42501)', async (table) => {
    const a = await fixture();
    const truncate = sql`TRUNCATE ${sql.identifier(table)}`;
    expect(await sqlState(asApp(a.tenantId, truncate))).toBe('42501');
  });
});
