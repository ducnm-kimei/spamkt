// Tenant bootstrap through platform access (S1-03f; CLAUDE.md invariant 1 exception 3): the one
// step of creating a tenant that spa_app will no longer be allowed to do (S1-03g), as spa_platform
// in withPlatformTenant(tenantId), with only the INSERT grant of migration 0008.
//
// Creates the tenant row only when it is absent and never reads, renames or deletes one:
// `INSERT ... ON CONFLICT DO NOTHING` without a conflict target needs INSERT alone (no SELECT, no
// RETURNING, no UPDATE). A target needs SELECT on its columns: spa_platform reads only the directory
// columns of tenants (id, slug, name, status, created_at, updated_at; 0019, widened by 0023), so `ON CONFLICT (id)` would work but not skip a slug held by
// another tenant (test/tenant/seed.test.ts). Without a target every unique violation is skipped.
// tenants' unique keys are (id), (tenant_id, id) and (slug) (S1-04b), and id = tenant_id, so a
// skipped insert is either a row with this id or another tenant holding this slug. Both look alike
// here; the caller's read-back, under RLS (its
// own tenant only), tells them apart: no row means the insert was skipped for another tenant's
// row (SEED_TENANT_MISSING in dev-seed.ts), a row whose name or slug differs is a conflict. The set
// of unique keys is pinned by test/tenant/seed.test.ts: a new one fails it, so this helper is
// revisited then.
// The unique key serializes concurrent callers: a second insert of the same id waits for the first
// transaction, then does nothing.
//
// Everything the tenant owns (branches, keys, and checking that an existing row carries the
// expected values) is the caller's next withTenant transaction.
// Tenant creation itself is atomic provisioning now (provision_tenant, S1-16f/g: ProvisionTenantService).
// insertTenantIfAbsent remains only for the bare-row test fixtures until S1-16h/i migrate them; the
// dev seed no longer uses it. The rest of this module (plan, subscription, admin lookup) is still live.
import { asc, eq, or } from 'drizzle-orm';
import { plans, platformAdmins, subscriptions, tenants } from '../../db/schema/index.js';
import { withPlatform, withPlatformTenant } from '../../platform/db/index.js';

/**
 * Inserts tenant `tenantId` named `name` with slug `slug` unless a row with that id or that slug
 * exists (left unchanged). The caller must read the row back and compare both values.
 */
export async function insertTenantIfAbsent(
  tenantId: string,
  name: string,
  slug: string,
): Promise<void> {
  await withPlatformTenant(tenantId, (tx) =>
    tx.insert(tenants).values({ id: tenantId, tenantId, name, slug }).onConflictDoNothing(),
  );
}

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
