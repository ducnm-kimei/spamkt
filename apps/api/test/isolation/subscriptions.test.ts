// subscriptions as the runtime roles see it (S1-04d, migration 0013; CLAUDE.md invariants 1-3).
// Tenant-isolated under FORCE RLS: tenant A never reads or changes tenant B's row through spa_app, and
// spa_platform only reads (never writes) across tenants. spa_app reads its own row and updates used_branches / used_users only (explicit
// SQL: a Drizzle update() also sets updated_at, which is not granted); spa_platform inserts the
// row and updates plan, quotas and dates in the tenant of withPlatformTenant; since 0023 it also
// SELECTs every subscription (platform_directory), never DELETE. Owner-side catalog, constraint and backfill checks: test/db/subscriptions.test.sql.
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
import { createBareTenant } from '../support/bare-tenant-fixture.js';

const DENIED = '42501';
let trialId: string;

/** A tenant with a trial subscription (quotas 2 / 10), created as spa_platform. */
async function subscribedTenant(name = 'Spa sub') {
  const id = await createBareTenant(name);
  await withPlatformTenant(id, (tx) =>
    tx
      .insert(subscriptions)
      .values({ tenantId: id, planId: trialId, branchQuota: 2, userQuota: 10 }),
  );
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

  it("spa_platform in A's context cannot create or change B's row (WITH CHECK, 42501)", async () => {
    const [a, b] = [await subscribedTenant('Spa A'), await createBareTenant('Spa B')];
    const forB = withPlatformTenant(a, (tx) =>
      tx
        .insert(subscriptions)
        .values({ tenantId: b, planId: trialId, branchQuota: 1, userQuota: 1 }),
    );
    expect(await sqlState(forB)).toBe(DENIED);
    expect(await rowsOf(b)).toEqual([]);
    // An unconditional UPDATE reaches A's row only.
    const c = await subscribedTenant('Spa C');
    const beforeC = await rowsOf(c);
    await asPlatform(a, sql`UPDATE subscriptions SET branch_quota = 9, updated_at = now()`);
    expect((await rowsOf(a))[0]!.branchQuota).toBe(9);
    expect(await rowsOf(c)).toEqual(beforeC);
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

describe('subscriptions as spa_platform: plan, quotas and dates, no DELETE', () => {
  it('changes plan quotas and dates of the selected tenant, also below current use', async () => {
    const a = await subscribedTenant();
    await asApp(a, sql`UPDATE subscriptions SET used_branches = 2`);
    await asPlatform(
      a,
      sql`UPDATE subscriptions SET branch_quota = 1, user_quota = 3,
            ends_at = now() + interval '30 days', updated_at = now()`,
    );
    expect((await rowsOf(a))[0]).toMatchObject({ branchQuota: 1, userQuota: 3, usedBranches: 2 });
  });

  it.each([
    ['used_branches', sql`UPDATE subscriptions SET used_branches = 0`],
    ['used_users', sql`UPDATE subscriptions SET used_users = 0`],
    ['DELETE', sql`DELETE FROM subscriptions`],
  ])('is denied %s (42501)', async (_what, statement) => {
    const a = await subscribedTenant();
    const before = await rowsOf(a);
    expect(await sqlState(asPlatform(a, statement))).toBe(DENIED);
    expect(await rowsOf(a)).toEqual(before);
  });

  // Since S1-16b (migration 0023) spa_platform reads every column of every tenant's subscription
  // (platform_directory); its writes still reach the selected tenant only (tenant predicate).
  it('reads every tenant subscription without a tenant, and writes only the selected tenant', async () => {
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
    const beforeB = await rowsOf(b);
    const written = await asPlatform(
      a,
      sql`UPDATE subscriptions SET branch_quota = 7, updated_at = now()
           WHERE branch_quota > 0 RETURNING tenant_id`,
    );
    expect(written.rows).toEqual([{ tenant_id: a }]);
    expect(await rowsOf(b)).toEqual(beforeB);
    const crossed = await asPlatform(
      a,
      sql`UPDATE subscriptions SET branch_quota = 9 WHERE tenant_id = ${b} RETURNING id`,
    );
    expect(crossed.rows).toEqual([]);
    expect(
      await sqlState(asPlatform(a, sql`DELETE FROM subscriptions WHERE tenant_id = ${b}`)),
    ).toBe(DENIED);
    // No INSERT for another tenant (WITH CHECK), and counters stay spa_app's (no column grant).
    const insertForB = asPlatform(
      a,
      sql`INSERT INTO subscriptions (id, tenant_id, plan_id, branch_quota, user_quota)
           VALUES (gen_random_uuid(), ${b}, ${trialId}, 1, 1)`,
    );
    expect(await sqlState(insertForB)).toBe(DENIED);
    expect(await sqlState(asPlatform(a, sql`UPDATE subscriptions SET used_users = 4`))).toBe(
      DENIED,
    );
    expect(await rowsOf(b)).toEqual(beforeB);
  });

  it('rejects zero quotas and an end before the start (23514); a second row is a no-op conflict', async () => {
    const a = await subscribedTenant();
    for (const statement of [
      sql`UPDATE subscriptions SET branch_quota = 0`,
      sql`UPDATE subscriptions SET user_quota = -1`,
      // starts_at defaults to the insert time (no SELECT, so no reference to the column itself).
      sql`UPDATE subscriptions SET ends_at = now() - interval '1 day'`,
    ]) {
      expect(await sqlState(asPlatform(a, statement))).toBe('23514');
    }
    const second = withPlatformTenant(a, (tx) =>
      tx
        .insert(subscriptions)
        .values({ tenantId: a, planId: trialId, branchQuota: 1, userQuota: 1 }),
    );
    expect(await sqlState(second)).toBe('23505');
    expect(await rowsOf(a)).toHaveLength(1);
  });
});
