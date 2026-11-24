// Platform-side bootstrap helpers (S1-03f; CLAUDE.md invariant 1 exception 3): plan and admin
// lookup as spa_platform. The subscription is written by provision_tenant (its direct INSERT went
// in migration 0029). Tenant creation itself is atomic provisioning (provision_tenant, S1-16f/g:
// ProvisionTenantService); spa_platform's INSERT on tenants was revoked in S1-16i (migration
// 0027), so there is no tenant-row insert here any more.
import { asc, eq, or } from 'drizzle-orm';
import { plans, platformAdmins, tenants } from '../../db/schema/index.js';
import { withPlatform } from '../../platform/db/index.js';

/** A plan definition for ensurePlan (the columns a bootstrap plan sets). */
export interface PlanDefinition {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly maxBranches: number;
  readonly maxUsers: number;
  /** Plan features (text[]); when absent the column's DB default applies. */
  readonly features?: readonly string[];
}

/**
 * Ensures catalog plan `plan.code` (S1-04d): inserted when absent, an existing row (an operator's
 * edits included) left unchanged. plans is a global table without RLS: withPlatform, no tenant.
 * Returns the stored row's id, or undefined when the code is absent after the insert (its fixed id
 * belongs to another code).
 */
export async function ensurePlan(plan: PlanDefinition): Promise<string | undefined> {
  return withPlatform(async (tx) => {
    const { features, ...columns } = plan;
    await tx
      .insert(plans)
      .values(features ? { ...columns, features: [...features] } : columns)
      .onConflictDoNothing();
    const [row] = await tx.select({ id: plans.id }).from(plans).where(eq(plans.code, plan.code));
    return row?.id;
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
