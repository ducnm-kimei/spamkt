// The tenant directory for maintenance (S1-06c, migration 0019; CLAUDE.md invariant 1 exception 3,
// Q-14 (a)). spa_platform reads the id of every tenant without a tenant context, and nothing else:
// no other tenants column, no tenant business table; its INSERT / UPDATE on tenants keep the tenant
// predicate; spa_app still sees its own tenant only. listTenantIdsPage walks every tenant (active
// and suspended, with or without a domain) in disjoint keyset pages. Tenants are never deleted and
// other test files add tenants concurrently, so assertions look for the fixture tenants only.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { tenants } from '../../src/db/schema/index.js';
import {
  listTenantIdsPage,
  TENANT_PAGE_MAX,
} from '../../src/modules/platform/maintenance-tenant.repository.js';
import {
  closeDatabase,
  withPlatform,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import {
  errorSqlState,
  failureOf,
  onFreshConnection,
  spyClientQueries,
  sqlState,
} from '../support/db.js';
import { createTestTenant, freshSlug } from '../support/tenant-fixture.js';

const DENIED = '42501';
const asPlatform = (statement: SQL) => withPlatform((tx) => tx.execute(statement));

/** Three fresh tenants: plain, suspended, and one with a routing domain. */
async function fixtureTenants() {
  const [plain, suspended, routed] = [
    await createTestTenant('Spa plain'),
    await createTestTenant('Spa suspended'),
    await createTestTenant('Spa routed'),
  ];
  await withPlatformTenant(suspended, (tx) =>
    tx.execute(sql`UPDATE tenants SET status = 'suspended' WHERE id = ${suspended}`),
  );
  await asPlatform(
    sql`INSERT INTO tenant_domains (id, tenant_id, hostname)
        VALUES (${uuidv7()}, ${routed}, ${`d-${uuidv7().slice(-12)}.spa.localhost`})`,
  );
  return [plain, suspended, routed];
}

/** Every tenant id, walking pages of `limit` until next is null. */
async function walk(limit: number) {
  const pages: (readonly string[])[] = [];
  let after: string | null = null;
  do {
    const page = await listTenantIdsPage(after, limit);
    pages.push(page.ids);
    after = page.next;
  } while (after !== null);
  return pages;
}

afterAll(async () => {
  await closeDatabase();
});

describe('listTenantIdsPage', () => {
  it('walks every tenant in ascending, disjoint pages, whatever its status or domains', async () => {
    const fixtures = await fixtureTenants();
    const pages = await walk(2);
    const ids = pages.flat();
    expect(pages.slice(0, -1).every((p) => p.length === 2)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(ids);
    expect(ids).toEqual(expect.arrayContaining(fixtures));
  });

  it('starts strictly after the cursor and returns next only for a full page', async () => {
    const [first, second] = [await createTestTenant(), await createTestTenant()];
    const page = await listTenantIdsPage(first, 1);
    expect(page.ids).toHaveLength(1);
    expect(page.ids[0]! > first).toBe(true);
    expect(page.next).toBe(page.ids[0]);
    expect((await listTenantIdsPage(second, TENANT_PAGE_MAX)).ids).not.toContain(second);
  });

  it.each([
    [null, 0],
    [null, TENANT_PAGE_MAX + 1],
    [null, 1.5],
    ['not-a-uuid', 10],
  ])('rejects cursor %s / limit %s before any SQL', async (afterId, limit) => {
    const spy = spyClientQueries();
    try {
      await expect(listTenantIdsPage(afterId, limit)).rejects.toBeInstanceOf(ZodError);
      expect(spy.calls).toEqual([]);
    } finally {
      spy.restore();
    }
  });
});

describe('spa_platform: tenant ids only', () => {
  it.each([
    sql`SELECT * FROM tenants`,
    sql`SELECT name FROM tenants`,
    sql`SELECT slug FROM tenants`,
    sql`SELECT status FROM tenants`,
    sql`SELECT settings FROM tenants`,
    sql`SELECT created_at FROM tenants`,
    sql`SELECT id FROM tenants WHERE status = 'active'`,
  ])('reads no other tenants column %# (42501)', async (statement) => {
    expect(await sqlState(asPlatform(statement))).toBe(DENIED);
  });

  // Inside a tenant context the tenant policies evaluate, so the refusal is the ACL itself (without
  // one the planner may fail first on the policy's current_setting, 42704).
  it.each([
    'branches',
    'subscriptions',
    'users',
    'user_sessions',
    'refresh_tokens',
    'user_credential_tokens',
    'otp_challenges',
    'outbox_events',
    'audit_logs',
  ])('reads nothing from %s (42501)', async (table) => {
    const tenant = await createTestTenant();
    const read = withPlatformTenant(tenant, (tx) => tx.execute(sql.raw(`SELECT 1 FROM ${table}`)));
    expect(await sqlState(read)).toBe(DENIED);
    expect(['42501', '42704']).toContain(
      await sqlState(asPlatform(sql.raw(`SELECT 1 FROM ${table}`))),
    );
  });

  it('writes to tenants still need the tenant context and reach that tenant only', async () => {
    const [a, b] = [await createTestTenant('Spa A'), await createTestTenant('Spa B')];
    const outside = asPlatform(sql`UPDATE tenants SET name = 'X' WHERE id = ${a}`);
    expect(await sqlState(outside)).toBe('42704');
    const crossed = await withPlatformTenant(a, (tx) =>
      tx.execute(sql`UPDATE tenants SET name = 'X' WHERE id = ${b}`),
    );
    expect(crossed.rowCount).toBe(0);
    const own = await withPlatformTenant(a, (tx) =>
      tx.execute(sql`UPDATE tenants SET name = 'Spa A2' WHERE id = ${a}`),
    );
    expect(own.rowCount).toBe(1);
    const other = uuidv7();
    const foreign = withPlatformTenant(a, (tx) =>
      tx.insert(tenants).values({ id: other, tenantId: other, name: 'X', slug: freshSlug() }),
    );
    expect(await sqlState(foreign)).toBe(DENIED);
    const names = async (id: string) =>
      withTenant(id, (tx) => tx.select({ name: tenants.name }).from(tenants));
    expect(await names(a)).toEqual([{ name: 'Spa A2' }]);
    expect(await names(b)).toEqual([{ name: 'Spa B' }]);
  });
});

describe('spa_app: unchanged', () => {
  it('sees its own tenant only, and fails closed without a tenant context', async () => {
    const [a] = [await createTestTenant('Spa A'), await createTestTenant('Spa B')];
    const seen = await withTenant(a, (tx) => tx.select({ id: tenants.id }).from(tenants));
    expect(seen).toEqual([{ id: a }]);
    const error = await failureOf(() => onFreshConnection((q) => q('SELECT id FROM tenants')));
    expect(errorSqlState(error)).toBe('42704');
  });
});
