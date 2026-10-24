// DEVELOPMENT ONLY: the demo fixture of `make seed` (S0-09c; CLAUDE.md invariants 1, 7, 8). Only
// src/seed.ts imports this module (outside platform/db, which does not export it), after its
// NODE_ENV / SEED_ALLOW / DB_NAME guard; it then checks databaseEnvironment() before any write.
// Not in the runtime image (tsconfig.build.json excludes it).
//
// `make seed` has two steps (owner decision 1(a) on #108):
//   1. createSeedTenant (here), in two recoverable stages (S1-03f):
//      a. the tenant row, only when absent, as spa_platform (insertTenantIfAbsent,
//         modules/platform/tenant-bootstrap.ts): spa_app may not create tenants (S1-03g);
//      b. as spa_app in ONE withTenant transaction: the tenant row is validated, then branches +
//         CryptoService.initialize (owner decision 5a on #43) commit or roll back together.
//      Not atomic across the two pools: a failure after (a) leaves a bare tenant row, and a rerun
//      completes it (full atomic provisioning is S1-16). Existing fixture rows are validated,
//      never renamed or overwritten; keys are never rotated.
//   2. apps/api/db/dev/seed-domains.sql, run by psql in the Compose `migrate` service (the only
//      holder of spa_migrator's password): the demo hostname row in tenant_domains. No application
//      code connects as spa_migrator, and spa_app keeps no privilege on that table.
// No audit event: fixtures are not a tenant-settings change by a user, and the AuditWriter catalog
// is closed. Owner users and roles come with their schema in S1.
import { eq, sql } from 'drizzle-orm';
import { branches, tenants } from './db/schema/index.js';
import { insertTenantIfAbsent } from './modules/platform/tenant-bootstrap.js';
import { type Tx, withTenant } from './platform/db/index.js';
import type { SeedFixture } from './seed.js';

/** For src/seed.ts, which ends every pool (spa_app's and spa_platform's) after its run. */
export { closeDatabase } from './platform/db/index.js';

const SEED_ERRORS = {
  SEED_FIXTURE_CONFLICT: 'the fixture tenant or branches exist with other values; left unchanged',
  // The platform stage committed nothing visible: its targetless ON CONFLICT skipped the insert
  // for another unique key (e.g. another tenant holds the slug), or the row is not this tenant's
  // (tenant-bootstrap.ts).
  SEED_TENANT_MISSING: 'the fixture tenant row is absent after the platform stage',
} as const;

/** Stable code, fixed message: no id, name, SQL or credential. */
export class SeedError extends Error {
  override readonly name = 'SeedError';
  constructor(readonly code: keyof typeof SEED_ERRORS = 'SEED_FIXTURE_CONFLICT') {
    super(SEED_ERRORS[code]);
  }
}

/**
 * The database's app.environment marker as spa_app sees it (null when unset): 'development' only on
 * the dev compose's Postgres. Read through withTenant (no tenant table touched), the seed's only
 * connection path.
 */
export async function databaseEnvironment(tenantId: string) {
  const { rows } = await withTenant(tenantId, (tx) =>
    tx.execute<{ env: string | null }>(
      sql`SELECT nullif(current_setting('app.environment', true), '') AS env`,
    ),
  );
  return rows[0]?.env ?? null;
}

/** Initializes the tenant's keys inside the given transaction (CryptoService.initialize). */
export type InitializeKeys = (tx: Tx, tenantId: string) => Promise<number>;

/**
 * Creates (or validates) the fixture tenant and branches and initializes its keys: the tenant row
 * when absent as spa_platform, then one withTenant transaction as spa_app. Returns the newest DEK
 * version. Concurrent runs converge: each ON CONFLICT DO NOTHING waits for the other run's commit,
 * then the rows are read back and validated. A rerun completes a run that stopped between stages.
 */
export async function createSeedTenant(fixture: SeedFixture, initializeKeys: InitializeKeys) {
  const { tenantId } = fixture;
  await insertTenantIfAbsent(tenantId, fixture.name, fixture.slug);
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx
      .select({ name: tenants.name, slug: tenants.slug })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    if (tenant.length === 0) throw new SeedError('SEED_TENANT_MISSING');
    if (tenant[0]!.name !== fixture.name || tenant[0]!.slug !== fixture.slug) throw new SeedError();
    await tx
      .insert(branches)
      .values(fixture.branches.map((b) => ({ id: b.id, tenantId, name: b.name })))
      .onConflictDoNothing({ target: branches.id });
    // RLS: only this tenant's branches. A fixture id taken by another tenant is simply absent.
    const found = new Map(
      (await tx.select({ id: branches.id, name: branches.name }).from(branches)).map((b) => [
        b.id,
        b.name,
      ]),
    );
    if (fixture.branches.some((b) => found.get(b.id) !== b.name)) throw new SeedError();
    return initializeKeys(tx, tenantId);
  });
}
