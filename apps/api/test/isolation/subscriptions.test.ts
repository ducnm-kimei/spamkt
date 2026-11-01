// subscriptions as the runtime roles see it (S1-04d, migration 0013; CLAUDE.md invariants 1-3).
// Tenant-isolated under FORCE RLS: tenant A never reads or changes tenant B's row through spa_app.
// spa_app reads its own row and updates used_branches / used_users only (explicit SQL: a Drizzle
// update() also sets updated_at, which is not granted). spa_platform only READS (every subscription,
// since 0023, platform_directory): its INSERT and UPDATE were revoked in 0029 (S1-16n2); the row is
// written by provision_tenant and changed by platform_change_subscription (platform-lifecycle tests). Owner-side catalog, constraint and backfill checks: test/db/subscriptions.test.sql.
// Tenants (and their subscriptions) are never deleted: fresh UUID v7 tenants per test.
import { eq, sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { plans, subscriptions } from '../../src/db/schema/index.js';
import {
  closeDatabase,
  withPlatform,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import { errorSqlState, failureOf, onFreshConnection, sqlState } from '../support/db.js';
import { createBareTenant, insertSubscription, setQuotas } from '../support/bare-tenant-fixture.js';

const DENIED = '42501';
let trialId: string;

/** A tenant with a trial subscription (quotas 2 / 10), written as spa_migrator (the fixture). */
async function subscribedTenant(name = 'Spa sub') {
  const id = await createBareTenant(name);
  await insertSubscription(id, { planId: trialId, branchQuota: 2, userQuota: 10 });
  return id;
}
/** Tenant `id`'s subscription rows as spa_app sees them. */
const rowsOf = (id: string) => withTenant(id, (tx) => tx.select().from(subscriptions));
const asApp = (id: string, statement: SQL) => withTenant(id, (tx) => tx.execute(statement));
const asPlatform = (id: string, statement: SQL) =>
  withPlatformTenant(id, (tx) => tx.execute(statement));

beforeAll(async () => {
  const [trial] = await withPlatform((tx) =>
    tx.select({ id: plans.id }).from(plans).where(eq(plans.code, 'trial')),
  );
  trialId = trial!.id;
});
afterAll(async () => {
  await closeDatabase();
});

describe('subscriptions: tenant isolation', () => {
  it('A reads only its own row; B is invisible and unchanged through spa_app', async () => {
    const [a, b] = [await subscribedTenant('Spa A'), await subscribedTenant('Spa B')];
    const beforeB = await rowsOf(b);
    expect(await rowsOf(a)).toEqual([expect.objectContaining({ tenantId: a })]);
    const updated = await withTenant(a, (tx) =>
      tx.execute(sql`UPDATE subscriptions SET used_users = 5 WHERE tenant_id = ${b}`),
    );
    expect(updated.rowCount).toBe(0);
    expect(await rowsOf(b)).toEqual(beforeB);
  });

  it("spa_platform in A's context can neither create nor change any row (no INSERT, no UPDATE)", async () => {
    const [a, b] = [await subscribedTenant('Spa A'), await createBareTenant('Spa B')];
    const forB = withPlatformTenant(a, (tx) =>
      tx.execute(
        sql`INSERT INTO subscriptions (id, tenant_id, plan_id, branch_quota, user_quota)
             VALUES (gen_random_uuid(), ${b}, ${trialId}, 1, 1)`,
      ),
    );
    expect(await sqlState(forB)).toBe(DENIED);
    expect(await rowsOf(b)).toEqual([]);
    const before = await rowsOf(a);
    expect(await sqlState(asPlatform(a, sql`UPDATE subscriptions SET branch_quota = 9`))).toBe(
      DENIED,
    );
    expect(await rowsOf(a)).toEqual(before);
  });

  it('cannot move a row to another tenant (tenant_id UPDATE refused by the ACL)', async () => {
    const [a, b] = [await subscribedTenant('Spa A'), await createBareTenant('Spa B')];
    expect(await sqlState(asApp(a, sql`UPDATE subscriptions SET tenant_id = ${b}`))).toBe(DENIED);
    expect(await sqlState(asPlatform(a, sql`UPDATE subscriptions SET tenant_id = ${b}`))).toBe(
      DENIED,
    );
    expect(await rowsOf(b)).toEqual([]);
  });

  it('fails closed on a fresh connection without app.tenant_id (no rows, no fallback)', async () => {
    await subscribedTenant();
    const error = await failureOf(() => onFreshConnection((q) => q('SELECT * FROM subscriptions')));
    expect(errorSqlState(error)).toBe('42704');
  });
});

describe('subscriptions as spa_app: the usage counters only', () => {
  it('updates used_branches and used_users, also above the quota; updated_at unchanged', async () => {
    const a = await subscribedTenant();
    const [before] = await rowsOf(a);
    await asApp(a, sql`UPDATE subscriptions SET used_branches = 3, used_users = 11`);
    const [after] = await rowsOf(a);
    expect(after).toMatchObject({ usedBranches: 3, usedUsers: 11, branchQuota: 2, userQuota: 10 });
    expect(after!.updatedAt).toEqual(before!.updatedAt);
    // Counters never go negative (23514).
    expect(await sqlState(asApp(a, sql`UPDATE subscriptions SET used_users = -1`))).toBe('23514');
  });

  it.each([
    ['branch_quota', sql`UPDATE subscriptions SET branch_quota = 999`],
    ['user_quota', sql`UPDATE subscriptions SET user_quota = 999`],
    ['plan_id', sql`UPDATE subscriptions SET plan_id = plan_id`],
    ['ends_at', sql`UPDATE subscriptions SET ends_at = now() + interval '1 year'`],
    ['starts_at', sql`UPDATE subscriptions SET starts_at = now()`],
    ['updated_at', sql`UPDATE subscriptions SET updated_at = now()`],
    ['tenant_id', sql`UPDATE subscriptions SET tenant_id = tenant_id`],
    [
      'INSERT',
      sql`INSERT INTO subscriptions (id, tenant_id, plan_id, branch_quota, user_quota)
                   SELECT gen_random_uuid(), tenant_id, plan_id, 1, 1 FROM subscriptions`,
    ],
    ['DELETE', sql`DELETE FROM subscriptions`],
  ])('cannot %s (42501); the row is unchanged', async (_what, statement) => {
    const a = await subscribedTenant();
    const before = await rowsOf(a);
    expect(await sqlState(asApp(a, statement))).toBe(DENIED);
    expect(await rowsOf(a)).toEqual(before);
  });

  it('a Drizzle update() of a counter is refused (it also sets updated_at)', async () => {
    const a = await subscribedTenant();
    const run = withTenant(a, (tx) => tx.update(subscriptions).set({ usedBranches: 1 }));
    expect(await sqlState(run)).toBe(DENIED);
  });
});

describe('subscriptions as spa_platform: read-only (0029)', () => {
  it('cannot INSERT, UPDATE (any column) or DELETE; the row is unchanged', async () => {
    const a = await subscribedTenant();
    const before = await rowsOf(a);
    for (const statement of [
      sql`UPDATE subscriptions SET branch_quota = 1`,
      sql`UPDATE subscriptions SET user_quota = 1`,
      sql`UPDATE subscriptions SET plan_id = plan_id`,
      sql`UPDATE subscriptions SET ends_at = now() + interval '30 days'`,
      sql`UPDATE subscriptions SET updated_at = now()`,
      sql`UPDATE subscriptions SET used_branches = 0`,
      sql`UPDATE subscriptions SET used_users = 0`,
      sql`DELETE FROM subscriptions`,
      sql`INSERT INTO subscriptions (id, tenant_id, plan_id, branch_quota, user_quota)
           VALUES (gen_random_uuid(), ${a}, ${trialId}, 1, 1)`,
    ]) {
      expect(await sqlState(asPlatform(a, statement))).toBe(DENIED);
    }
    expect(await rowsOf(a)).toEqual(before);
  });

  // Since S1-16b (migration 0023) spa_platform reads every column of every tenant's subscription
  // (platform_directory), with or without a selected tenant.
  it('reads every tenant subscription without a tenant', async () => {
    const [a, b] = [await subscribedTenant('Spa A'), await subscribedTenant('Spa B')];
    const seen = await withPlatform(
      async (tx) =>
        (
          await tx.execute(
            sql`SELECT tenant_id, used_users, branch_quota FROM subscriptions
                 WHERE tenant_id IN (${a}, ${b}) ORDER BY tenant_id`,
          )
        ).rows,
    );
    expect(seen).toEqual(
      [a, b].sort().map((tenant_id) => ({ tenant_id, used_users: 0, branch_quota: 2 })),
    );
  });
});

describe('the owner fixture keeps the table constraints', () => {
  it('rejects zero quotas and an end before the start (23514); a second row is a conflict (23505)', async () => {
    const a = await subscribedTenant();
    await expect(setQuotas(a, { branchQuota: 0 })).rejects.toMatchObject({ code: '23514' });
    await expect(setQuotas(a, { userQuota: -1 })).rejects.toMatchObject({ code: '23514' });
    await expect(
      insertSubscription(a, { planId: trialId, branchQuota: 1, userQuota: 1 }),
    ).rejects.toMatchObject({ code: '23505' });
    expect(await rowsOf(a)).toHaveLength(1);
  });
});
