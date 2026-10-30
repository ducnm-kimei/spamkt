// Reads of the caller's own tenant (S1-12a), always inside withTenant (RLS): the profile row and its
// one subscription with the plan it points to. No tenant_domains access (spa_app has none): the
// default hostname is derived by the service. Rows are returned raw; the service projects them.
import { eq } from 'drizzle-orm';
import { plans, subscriptions, tenants } from '../../db/schema/index.js';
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
      usedBranches: subscriptions.usedBranches,
      usedUsers: subscriptions.usedUsers,
      startsAt: subscriptions.startsAt,
      endsAt: subscriptions.endsAt,
    })
    .from(subscriptions)
    .innerJoin(plans, eq(plans.id, subscriptions.planId))
    .where(eq(subscriptions.tenantId, tenantId));
  return row;
}
