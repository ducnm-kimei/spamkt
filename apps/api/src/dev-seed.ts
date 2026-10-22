// DEVELOPMENT ONLY: the demo fixture of `make seed` (S0-09c; CLAUDE.md invariants 1, 7, 8). Only
// src/seed.ts imports this module (outside platform/db, which does not export it), after its
// NODE_ENV / SEED_ALLOW / DB_NAME guard.
//
// `make seed` has two steps (owner decision 1(a) on #108):
//   1. createSeedTenant (here, as spa_app): tenant + branches + CryptoService.initialize in ONE
//      withTenant transaction (owner decision 5a on #43): all of it commits or rolls back together.
//      Existing fixture rows are validated, never renamed or overwritten; keys are never rotated.
//   2. apps/api/db/dev/seed-domains.sql, run by psql in the Compose `migrate` service (the only
//      holder of spa_migrator's password): the demo hostname row in tenant_domains. No application
//      code connects as spa_migrator, and spa_app keeps no privilege on that table.
// No audit event: fixtures are not a tenant-settings change by a user, and the AuditWriter catalog
// is closed. Owner users and roles come with their schema in S1.
import { eq } from 'drizzle-orm';
import { branches, tenants } from './db/schema/index.js';
import { type Tx, withTenant } from './platform/db/index.js';

/** A seed fixture: fixed ids, so every run targets the same rows. */
export interface SeedFixture {
  readonly tenantId: string;
  readonly name: string;
  readonly branches: readonly { readonly id: string; readonly name: string }[];
}

/**
 * The development demo tenant (fixed UUIDv7 ids, documented in README "Dữ liệu demo"). The tenant
 * id is repeated in apps/api/db/dev/seed-domains.sql, which maps demo.spa.localhost to it.
 */
export const DEMO_FIXTURE: SeedFixture = Object.freeze({
  tenantId: '0199f000-0000-7000-8000-00000000d001',
  name: 'Spa Demo',
  branches: Object.freeze([
    Object.freeze({ id: '0199f000-0000-7000-8000-00000000d101', name: 'Spa Demo - Cơ sở 1' }),
    Object.freeze({ id: '0199f000-0000-7000-8000-00000000d102', name: 'Spa Demo - Cơ sở 2' }),
  ]),
});

/** Stable code, fixed message: no id, name, SQL or credential. */
export class SeedError extends Error {
  override readonly name = 'SeedError';
  readonly code = 'SEED_FIXTURE_CONFLICT';
  constructor() {
    super('the fixture tenant or branches exist with other values; left unchanged');
  }
}

/** Initializes the tenant's keys inside the given transaction (CryptoService.initialize). */
export type InitializeKeys = (tx: Tx, tenantId: string) => Promise<number>;

/**
 * Creates (or validates) the fixture tenant and branches and initializes its keys, in one
 * withTenant transaction as spa_app. Returns the newest DEK version. Concurrent runs converge:
 * ON CONFLICT DO NOTHING waits for the other run's commit, then the rows are read back and validated.
 */
export function createSeedTenant(fixture: SeedFixture, initializeKeys: InitializeKeys) {
  const { tenantId } = fixture;
  return withTenant(tenantId, async (tx) => {
    await tx
      .insert(tenants)
      .values({ id: tenantId, tenantId, name: fixture.name })
      .onConflictDoNothing();
    const tenant = await tx
      .select({ name: tenants.name })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    if (tenant.length !== 1 || tenant[0]!.name !== fixture.name) throw new SeedError();
    await tx
      .insert(branches)
      .values(fixture.branches.map((b) => ({ id: b.id, tenantId, name: b.name })))
      .onConflictDoNothing();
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
