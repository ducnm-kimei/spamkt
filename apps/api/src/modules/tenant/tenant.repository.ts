// Reads of the caller's own tenant (S1-12a), always inside withTenant (RLS): the profile row and its
// one subscription with the plan it points to. No tenant_domains access (spa_app has none): the
// default hostname is derived by the service. Rows are returned raw; the service projects them.
import { and, count, eq, ne, sql } from 'drizzle-orm';
import { branches, plans, subscriptions, tenants, users } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';

export async function findTenantProfile(tx: Tx, tenantId: string) {
  const [row] = await tx
    .select({
      id: tenants.id,
      name: tenants.name,
      slug: tenants.slug,
      settings: tenants.settings,
    })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  return row;
}

/** The inactive plan is kept: an existing subscription is never hidden because of its plan. */
export async function findTenantSubscription(tx: Tx, tenantId: string) {
  const [row] = await tx
    .select({
      planCode: plans.code,
      planName: plans.name,
      planActive: plans.active,
      features: plans.features,
      branchQuota: subscriptions.branchQuota,
      userQuota: subscriptions.userQuota,
      startsAt: subscriptions.startsAt,
      endsAt: subscriptions.endsAt,
    })
    .from(subscriptions)
    .innerJoin(plans, eq(plans.id, subscriptions.planId))
    .where(eq(subscriptions.tenantId, tenantId));
  if (row === undefined) return undefined;
  // The maintained counters are not guaranteed yet (provision_tenant leaves used_branches at 0), so
  // count live in the same transaction; S1-12d/S1-13 switch to the maintained counters.
  const [b] = await tx
    .select({ n: count() })
    .from(branches)
    .where(and(eq(branches.tenantId, tenantId), ne(branches.status, 'archived')));
  const [u] = await tx
    .select({ n: count() })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), ne(users.status, 'disabled')));
  return { ...row, usedBranches: b?.n ?? 0, usedUsers: u?.n ?? 0 };
}

/** Locks the tenant row (FOR NO KEY UPDATE: erd.md forbids FOR UPDATE on tenants) and reads it. */
export async function lockTenantProfile(tx: Tx, tenantId: string) {
  const [row] = await tx
    .select({ name: tenants.name, settings: tenants.settings })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .for('no key update');
  return row;
}

/** Only the given fields; the settings JSON is merged key by key, so other keys survive. */
export async function updateTenantProfile(
  tx: Tx,
  tenantId: string,
  change: { name?: string; brandColor?: string },
): Promise<void> {
  await tx
    .update(tenants)
    .set({
      ...(change.name === undefined ? {} : { name: change.name }),
      ...(change.brandColor === undefined
        ? {}
        : {
            settings: sql`jsonb_set(coalesce(${tenants.settings}, '{}'::jsonb), '{brandColor}', to_jsonb(${change.brandColor}::text))`,
          }),
    })
    .where(eq(tenants.id, tenantId));
}
