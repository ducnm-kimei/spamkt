// DEVELOPMENT ONLY: the demo fixture of `make seed` (S0-09c; CLAUDE.md invariants 1, 7, 8; #104
// item 4). Only src/seed.ts calls this, after its NODE_ENV / SEED_ALLOW / DB_NAME guard.
//
// Two steps, each idempotent, so a rerun completes whatever an earlier run left undone:
//   1. createSeedTenant: tenant + branches + CryptoService.initialize in ONE withTenant transaction
//      as spa_app (owner decision 5a on #43): all of it commits or rolls back together. Existing
//      fixture rows are validated, never renamed or overwritten; keys are never rotated.
//   2. registerSeedDomain: the hostname row in the global routing directory tenant_domains, on a
//      short-lived spa_migrator connection (the table's owner). spa_app, spa_relay and PUBLIC keep NO
//      privilege on tenant_domains and the API has no write path to it: the migrator password exists
//      only in the Compose `migrate` and `seed` containers. One fixed parameterized INSERT ... ON
//      CONFLICT DO NOTHING plus one fixed SELECT on that table; no other table, no SQL from callers,
//      and only a *.spa.localhost hostname. An existing row of another tenant is kept (no takeover).
// Neither step writes an audit event: fixtures are not a tenant-settings change by a user, and the
// AuditWriter catalog is closed. Owner users and roles come with their schema in S1.
import pg from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { eq } from 'drizzle-orm';
import { branches, isCanonicalHostname, tenants } from '../../db/schema/index.js';
import { loadMigratorDatabaseConfig } from '../config/database.js';
import { type Tx, withTenant } from './index.js';

/** A seed fixture: fixed ids, so every run targets the same rows. */
export interface SeedFixture {
  readonly tenantId: string;
  readonly name: string;
  readonly branches: readonly { readonly id: string; readonly name: string }[];
  readonly hostname: string;
}

/** The development demo tenant (fixed UUIDv7 ids, documented in README "Dữ liệu demo"). */
export const DEMO_FIXTURE: SeedFixture = Object.freeze({
  tenantId: '0199f000-0000-7000-8000-00000000d001',
  name: 'Spa Demo',
  branches: Object.freeze([
    Object.freeze({ id: '0199f000-0000-7000-8000-00000000d101', name: 'Spa Demo - Cơ sở 1' }),
    Object.freeze({ id: '0199f000-0000-7000-8000-00000000d102', name: 'Spa Demo - Cơ sở 2' }),
  ]),
  hostname: 'demo.spa.localhost',
});

/** Only hostnames under the dev wildcard can be registered here. */
const SEED_HOST_SUFFIX = '.spa.localhost';

const MESSAGES = {
  SEED_FIXTURE_CONFLICT: 'the fixture tenant or branches exist with other values; left unchanged',
  SEED_DOMAIN_INVALID: 'the seed hostname must be a canonical *.spa.localhost name',
  SEED_DOMAIN_CONFLICT: 'the seed hostname is registered to another tenant; left unchanged',
} as const;

/** Stable code, fixed message: no id, hostname, SQL or credential. */
export class SeedError extends Error {
  override readonly name = 'SeedError';
  constructor(readonly code: keyof typeof MESSAGES) {
    super(MESSAGES[code]);
  }
}

/** Initializes the tenant's keys inside the given transaction (CryptoService.initialize). */
export type InitializeKeys = (tx: Tx, tenantId: string) => Promise<number>;

/**
 * Step 1: creates (or validates) the fixture tenant and branches and initializes its keys, in one
 * withTenant transaction. Returns the newest DEK version. Concurrent runs converge: ON CONFLICT DO
 * NOTHING waits for the other run's commit, then the rows are read back and validated.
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
    if (tenant.length !== 1 || tenant[0]!.name !== fixture.name) {
      throw new SeedError('SEED_FIXTURE_CONFLICT');
    }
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
    if (fixture.branches.some((b) => found.get(b.id) !== b.name)) {
      throw new SeedError('SEED_FIXTURE_CONFLICT');
    }
    return initializeKeys(tx, tenantId);
  });
}

/** application_name and bounds of registerSeedDomain's own connection. */
const MIGRATOR_CONNECTION = {
  application_name: 'spamkt-dev-seed',
  connectionTimeoutMillis: 5_000,
  statement_timeout: 5_000,
  query_timeout: 10_000,
} as const;
const INSERT_DOMAIN_SQL = `INSERT INTO public.tenant_domains (id, tenant_id, hostname)
  VALUES ($1::uuid, $2::uuid, $3::text) ON CONFLICT (hostname) DO NOTHING`;
const DOMAIN_OWNER_SQL = 'SELECT tenant_id FROM public.tenant_domains WHERE hostname = $1::text';

/**
 * Step 2: maps the fixture hostname to its tenant in tenant_domains, as spa_migrator (DB_MIGRATOR_*
 * from `env`). A no-op when that exact mapping exists; SEED_DOMAIN_CONFLICT (row kept) when the
 * hostname belongs to another tenant. The tenant must exist (FK): run createSeedTenant first.
 */
export async function registerSeedDomain(
  fixture: Pick<SeedFixture, 'tenantId' | 'hostname'>,
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const { tenantId, hostname } = fixture;
  if (!isCanonicalHostname(hostname) || !hostname.endsWith(SEED_HOST_SUFFIX)) {
    throw new SeedError('SEED_DOMAIN_INVALID');
  }
  const client = new pg.Client({ ...loadMigratorDatabaseConfig(env), ...MIGRATOR_CONNECTION });
  client.on('error', () => undefined); // a dying backend rejects the pending query instead
  await client.connect();
  try {
    // Two statements, not one: after waiting on a concurrent insert, only a new statement (a new
    // READ COMMITTED snapshot) sees the row that won.
    await client.query(INSERT_DOMAIN_SQL, [uuidv7(), tenantId, hostname]);
    const { rows } = await client.query<{ tenant_id: string }>(DOMAIN_OWNER_SQL, [hostname]);
    if (rows.length !== 1 || rows[0]!.tenant_id !== tenantId.toLowerCase()) {
      throw new SeedError('SEED_DOMAIN_CONFLICT');
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Both steps, in order. Safe to rerun; returns the tenant's newest DEK version. */
export async function seedTenant(
  fixture: SeedFixture,
  initializeKeys: InitializeKeys,
  env: Readonly<Record<string, string | undefined>>,
): Promise<number> {
  const keyVersion = await createSeedTenant(fixture, initializeKeys);
  await registerSeedDomain(fixture, env);
  return keyVersion;
}
