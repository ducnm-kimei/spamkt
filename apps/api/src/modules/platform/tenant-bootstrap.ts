// Platform-side bootstrap helpers (S1-03f; CLAUDE.md invariant 1 exception 3): plan, subscription
// and admin lookup as spa_platform. Tenant creation itself is atomic provisioning (provision_tenant,
// S1-16f/g: ProvisionTenantService); spa_platform's INSERT on tenants was revoked in S1-16i
// (migration 0027), so there is no tenant-row insert here any more.
import { asc, eq, or } from 'drizzle-orm';
import { plans, platformAdmins, subscriptions, tenants } from '../../db/schema/index.js';
import { withPlatform, withPlatformTenant } from '../../platform/db/index.js';

/** A plan definition for ensurePlan (the columns a bootstrap plan sets). */
export interface PlanDefinition {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly maxBranches: number;
  readonly maxUsers: number;
}

/**
 * Ensures catalog plan `plan.code` (S1-04d): inserted when absent, an existing row (an operator's
 * edits included) left unchanged. plans is a global table without RLS: withPlatform, no tenant.
 * Returns the stored row's id, or undefined when the code is absent after the insert (its fixed id
 * belongs to another code).
 */
export async function ensurePlan(plan: PlanDefinition): Promise<string | undefined> {
  return withPlatform(async (tx) => {
    await tx.insert(plans).values(plan).onConflictDoNothing();
    const [row] = await tx.select({ id: plans.id }).from(plans).where(eq(plans.code, plan.code));
    return row?.id;
  });
}

/**
 * Inserts the subscription of tenant `tenantId` on plan `planCode` unless the tenant has one (left
 * unchanged: another plan or quota set by the Super Admin is kept). Quotas are copied from the
 * plan's current row; counters start at 0 and are the caller's (spa_app) to set. As spa_platform in
 * withPlatformTenant: INSERT under the tenant policy, SELECT on plans, plus column SELECT on
 * subscriptions since 0023 (unused here). Targetless ON CONFLICT (needs INSERT alone): the only unique key a fresh id can hit is (tenant_id). The caller
 * reads the row back (SEED_SUBSCRIPTION_MISSING when absent).
 */
export async function insertSubscriptionIfAbsent(tenantId: string, planCode: string) {
  await withPlatformTenant(tenantId, async (tx) => {
    const [plan] = await tx
      .select({ id: plans.id, maxBranches: plans.maxBranches, maxUsers: plans.maxUsers })
      .from(plans)
      .where(eq(plans.code, planCode));
    if (!plan) return;
    await tx
      .insert(subscriptions)
      .values({
        tenantId,
        planId: plan.id,
        branchQuota: plan.maxBranches,
        userQuota: plan.maxUsers,
      })
      .onConflictDoNothing();
  });
}

/** The oldest active platform admin (the audit actor of a seeded tenant), or undefined. */
export async function findActivePlatformAdminId(): Promise<string | undefined> {
  const [admin] = await withPlatform((tx) =>
    tx
      .select({ id: platformAdmins.id })
      .from(platformAdmins)
      .where(eq(platformAdmins.status, 'active'))
      .orderBy(asc(platformAdmins.createdAt))
      .limit(1),
  );
  return admin?.id;
}

/** Ids of the tenants holding this id or this slug (the directory columns spa_platform may read). */
export async function tenantIdsByIdOrSlug(tenantId: string, slug: string): Promise<string[]> {
  const rows = await withPlatform((tx) =>
    tx
      .select({ id: tenants.id })
      .from(tenants)
      .where(or(eq(tenants.id, tenantId), eq(tenants.slug, slug))),
  );
  return rows.map((r) => r.id);
}
