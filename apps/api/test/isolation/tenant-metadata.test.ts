// Tenant metadata writes by the runtime roles (S1-04b, migration 0011; CLAUDE.md invariants 1-3):
// spa_app UPDATEs only name, settings and updated_at of its own tenant; spa_platform INSERTs and
// UPDATEs only name, status and updated_at, under the tenant predicate (the tenant of
// withPlatformTenant), reading only the directory columns (S1-06c, 0019; S1-16b, 0023). Every INSERT names the slug (no default). The owner-side catalog and backfill checks are
// test/db/tenant-metadata.test.sql. Tenants are never deleted: fresh UUID v7 tenants per test.
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { tenants, TENANT_SLUG } from '../../src/db/schema/index.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { sqlState } from '../support/db.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant, freshSlug } from '../support/tenant-fixture.js';

const DENIED = '42501';
/** Tenant `id` as it sees itself (spa_app). */
const row = async (id: string) =>
  (await withTenant(id, (tx) => tx.select().from(tenants).where(eq(tenants.id, id))))[0]!;

afterAll(async () => {
  await closeDatabase();
});

describe('tenant slug bootstrap', () => {
  // Rows are written as the table owner (spa_migrator, what provision_tenant runs as): spa_platform
  // holds no INSERT on tenants since 0027 (S1-16i).
  const insertAsOwner = (id: string, name: string, slug?: string) =>
    asOwnerTenant(id, (client) =>
      slug === undefined
        ? client.query('INSERT INTO tenants (id, tenant_id, name) VALUES ($1, $1, $2)', [id, name])
        : client.query('INSERT INTO tenants (id, tenant_id, name, slug) VALUES ($1, $1, $2, $3)', [
            id,
            name,
            slug,
          ]),
    );

  it('a slug is required (no default, 23502); status active and settings {} by default', async () => {
    const a = uuidv7();
    expect(await sqlState(insertAsOwner(a, 'Spa no slug'))).toBe('23502');
    const b = await createTestTenant();
    expect(await row(b)).toMatchObject({ status: 'active', settings: {} });
    expect((await row(b)).slug).toMatch(new RegExp(TENANT_SLUG));
  });

  it('an explicit slug is kept; another tenant cannot reuse it (23505)', async () => {
    const slug = freshSlug();
    const a = uuidv7();
    await insertAsOwner(a, 'Spa slug', slug);
    expect((await row(a)).slug).toBe(slug);
    const b = uuidv7();
    expect(await sqlState(insertAsOwner(b, 'Spa dup', slug))).toBe('23505');
    // Bad characters, and a 79-character slug the pattern alone would allow (length bound).
    for (const bad of ['Bad_Slug', Array.from({ length: 40 }, () => 'a').join('-')]) {
      expect(await sqlState(insertAsOwner(b, 'Spa bad', bad)), bad).toBe('23514');
    }
  });

  it('spa_platform cannot insert a tenant row (42501, INSERT revoked in 0027)', async () => {
    const a = uuidv7();
    const insert = withPlatformTenant(a, (tx) =>
      tx.insert(tenants).values({ id: a, tenantId: a, name: 'Spa platform', slug: freshSlug() }),
    );
    expect(await sqlState(insert)).toBe(DENIED);
  });
});

describe('spa_app: profile columns only', () => {
  it('updates name and settings of its own tenant (Drizzle sets updated_at)', async () => {
    const a = await createTestTenant('Spa A');
    const before = await row(a);
    await withTenant(a, (tx) =>
      tx
        .update(tenants)
        .set({ name: 'Spa A2', settings: { brandColor: '#aa3366' } })
        .where(eq(tenants.id, a)),
    );
    const after = await row(a);
    expect(after).toMatchObject({
      name: 'Spa A2',
      settings: { brandColor: '#aa3366' },
      slug: before.slug,
      status: 'active',
    });
    expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(before.updatedAt.getTime());
  });

  it.each([
    ['slug', sql`UPDATE tenants SET slug = 'spa-renamed'`],
    ['status', sql`UPDATE tenants SET status = 'suspended'`],
    ['id', sql`UPDATE tenants SET id = id`],
    ['tenant_id', sql`UPDATE tenants SET tenant_id = tenant_id`],
    ['created_at', sql`UPDATE tenants SET created_at = now()`],
  ])('cannot UPDATE %s (42501)', async (_column, statement) => {
    const a = await createTestTenant();
    const before = await row(a);
    expect(await sqlState(withTenant(a, (tx) => tx.execute(statement)))).toBe(DENIED);
    expect(await row(a)).toEqual(before);
  });

  it("cannot touch another tenant's row", async () => {
    const [a, b] = [await createTestTenant('Spa A'), await createTestTenant('Spa B')];
    const updated = await withTenant(a, (tx) =>
      tx.update(tenants).set({ name: 'hacked' }).where(eq(tenants.id, b)).returning(),
    );
    expect(updated).toEqual([]);
    expect((await row(b)).name).toBe('Spa B');
  });
});

describe('spa_platform: name and status, tenant-scoped', () => {
  it("suspends and renames the selected tenant only; another tenant's row is untouched", async () => {
    const [a, b] = [await createTestTenant('Spa A'), await createTestTenant('Spa B')];
    const beforeB = await row(b);
    await withPlatformTenant(a, (tx) =>
      tx.execute(sql`UPDATE tenants SET status = 'suspended', name = 'Spa A*', updated_at = now()`),
    );
    expect(await row(a)).toMatchObject({ status: 'suspended', name: 'Spa A*' });
    expect(await row(b)).toEqual(beforeB);
    // Reactivation is the same grant.
    await withPlatformTenant(a, (tx) => tx.execute(sql`UPDATE tenants SET status = 'active'`));
    expect((await row(a)).status).toBe('active');
  });

  // Since the directory (S1-06c, 0019) spa_platform may filter on id: inside tenant A it reads the
  // directory columns of every tenant (CLAUDE.md invariant 1 exception 3), but its writes still reach A only.
  it('filters on id within its tenant only: B is never written, though every id is readable', async () => {
    const [a, b] = [await createTestTenant('Spa A'), await createTestTenant('Spa B')];
    const beforeB = await row(b);
    const ids = await withPlatformTenant(
      a,
      async (tx) =>
        (await tx.execute(sql`SELECT id FROM tenants WHERE id IN (${a}, ${b}) ORDER BY id`)).rows,
    );
    expect(ids).toEqual([a, b].sort().map((id) => ({ id })));
    const crossed = await withPlatformTenant(a, (tx) =>
      tx.execute(sql`UPDATE tenants SET status = 'suspended' WHERE id = ${b} RETURNING id`),
    );
    expect(crossed.rows).toEqual([]);
    // The granted column reaches no row of B either; columns outside the grant are refused by the ACL.
    const renamed = await withPlatformTenant(a, (tx) =>
      tx.execute(sql`UPDATE tenants SET name = 'X' WHERE id = ${b} RETURNING id`),
    );
    expect(renamed.rows).toEqual([]);
    for (const set of [sql`slug = 'x-up'`, sql`tenant_id = ${a}`]) {
      const outside = withPlatformTenant(a, (tx) =>
        tx.execute(sql`UPDATE tenants SET ${set} WHERE id = ${b}`),
      );
      expect(await sqlState(outside)).toBe(DENIED);
    }
    // And no INSERT at all (revoked in 0027), upsert included.
    const upsert = withPlatformTenant(a, (tx) =>
      tx.execute(sql`INSERT INTO tenants (id, tenant_id, name, slug) VALUES (${b}, ${b}, 'X', 'x-up')
                     ON CONFLICT (id) DO UPDATE SET name = 'X'`),
    );
    expect(await sqlState(upsert)).toBe(DENIED);
    expect(await row(b)).toEqual(beforeB);
    const own = await withPlatformTenant(a, (tx) =>
      tx.execute(sql`UPDATE tenants SET status = 'suspended' WHERE id = ${a} RETURNING id`),
    );
    expect(own.rows).toEqual([{ id: a }]);
  });

  it.each([
    ['slug', sql`UPDATE tenants SET slug = 'spa-renamed'`],
    ['settings', sql`UPDATE tenants SET settings = '{}'`],
    ['tenant_id', sql`UPDATE tenants SET tenant_id = tenant_id`],
    // SELECT is granted on the directory columns only (S1-06c, S1-16b 0023): a WHERE or RETURNING
    // on settings or tenant_id is refused too.
    ['a WHERE on settings', sql`UPDATE tenants SET status = 'suspended' WHERE settings = '{}'`],
    ['RETURNING tenant_id', sql`UPDATE tenants SET status = 'suspended' RETURNING tenant_id`],
    ['DELETE', sql`DELETE FROM tenants`],
  ])('is denied %s (42501)', async (_what, statement) => {
    const a = await createTestTenant();
    const before = await row(a);
    expect(await sqlState(withPlatformTenant(a, (tx) => tx.execute(statement)))).toBe(DENIED);
    expect(await row(a)).toEqual(before);
  });

  it('rejects an invalid status (23514)', async () => {
    const a = await createTestTenant();
    const bad = withPlatformTenant(a, (tx) => tx.execute(sql`UPDATE tenants SET status = 'gone'`));
    expect(await sqlState(bad)).toBe('23514');
  });
});
