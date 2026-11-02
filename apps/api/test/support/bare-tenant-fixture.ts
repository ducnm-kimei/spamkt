// TEST-ONLY bare tenant fixture (S1-16h1): a tenant ROW and nothing else (no domain, subscription,
// keys, roles, branch or owner), for suites whose subject is an empty or custom-seeded tenant (own
// subscription row, own roles, own tenant keys, seed-system-roles, own branch quota).
//
// It writes as spa_migrator, the schema owner, over a small shared pool with
// app.tenant_id set (policy tenant_isolation applies to it), NOT as spa_platform: spa_platform's
// temporary INSERT grant on tenants is revoked in S1-16i. The tools container receives the
// migrator credentials for this alone (compose.yaml); nothing in src/ uses them.
//
// createTestTenant (tenant-fixture.ts) is this function under its old name. Tenants are never deleted; each test takes
// fresh UUID v7 tenants, which RLS hides from every other tenant.
import pg from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { loadMigratorDatabaseConfig } from '../../src/platform/config/database.js';

/**
 * A fresh, valid slug (tenants_slug_format, S1-04b): 's-' + the last 20 hex digits of a UUID v7
 * (its random part), so it never collides in practice. Tenants have no slug default: every
 * fixture names one.
 */
export const freshSlug = () => `s-${uuidv7().replaceAll('-', '').slice(-20)}`;

// One small spa_migrator pool per process, created on first use. Idle connections are dropped
// after 1 s, so a test process never keeps it open (nothing has to close it).
let pool: pg.Pool | undefined;
const ownerPool = (): pg.Pool =>
  (pool ??= new pg.Pool({
    ...loadMigratorDatabaseConfig(),
    max: 3,
    idleTimeoutMillis: 1000,
  }));

/**
 * Runs `steps` as spa_migrator in one transaction with app.tenant_id = `id`; commits when it
 * resolves, rolls back when it throws (the error is rethrown). For tests that must write a tenant
 * row that is not valid (missing slug, bad slug, duplicate) and look at the database's refusal.
 */
export async function asOwnerTenant<T>(
  id: string,
  steps: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await ownerPool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [id]);
    const result = await steps(client);
    await client.query('COMMIT');
    client.release();
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
    throw error;
  }
}

/** Inserts tenant `id` (a fresh UUID v7 unless given) as spa_migrator and returns its id. */
export async function createBareTenant(
  name = 'Spa test',
  id: string = uuidv7(),
  slug: string = freshSlug(),
): Promise<string> {
  await asOwnerTenant(id, (client) =>
    client.query('INSERT INTO tenants (id, tenant_id, name, slug) VALUES ($1, $1, $2, $3)', [
      id,
      name,
      slug,
    ]),
  );
  return id;
}

/**
 * Sets tenant `id`'s status as spa_migrator (S1-16n1). spa_platform no longer writes tenants
 * directly: production changes go through platform_suspend_tenant / platform_reactivate_tenant;
 * a suite that only needs the state uses this (the cutoff trigger still applies).
 */
export async function setTenantStatus(id: string, status: 'active' | 'suspended'): Promise<void> {
  await asOwnerTenant(id, (c) =>
    c.query('UPDATE tenants SET status = $2 WHERE id = $1', [id, status]),
  );
}

export interface SubscriptionFixture {
  readonly planId: string;
  readonly branchQuota: number;
  readonly userQuota: number;
  readonly usedBranches?: number;
  readonly usedUsers?: number;
}

/** Inserts the tenant's subscription row as spa_migrator (production: provision_tenant). */
export async function insertSubscription(tenantId: string, s: SubscriptionFixture): Promise<void> {
  await asOwnerTenant(tenantId, (c) =>
    c.query(
      `INSERT INTO subscriptions (id, tenant_id, plan_id, branch_quota, user_quota, used_branches, used_users)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        uuidv7(),
        tenantId,
        s.planId,
        s.branchQuota,
        s.userQuota,
        s.usedBranches ?? 0,
        s.usedUsers ?? 0,
      ],
    ),
  );
}

/** Sets the tenant's quotas as spa_migrator (production: platform_change_subscription). */
export async function setQuotas(
  tenantId: string,
  q: { readonly branchQuota?: number; readonly userQuota?: number },
): Promise<void> {
  await asOwnerTenant(tenantId, (c) =>
    c.query(
      `UPDATE subscriptions SET branch_quota = coalesce($2, branch_quota),
         user_quota = coalesce($3, user_quota), updated_at = now()
       WHERE tenant_id = $1`,
      [tenantId, q.branchQuota ?? null, q.userQuota ?? null],
    ),
  );
}
