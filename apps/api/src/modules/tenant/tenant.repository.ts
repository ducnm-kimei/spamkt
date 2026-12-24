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
  change: {
    name?: string;
    brandColor?: string;
    pushPrivacy?: boolean;
    slaMinutes?: number | null;
    consentTextVersion?: string;
  },
): Promise<void> {
  let settings = sql`coalesce(${tenants.settings}, '{}'::jsonb)`;
  if (change.brandColor !== undefined) {
    settings = sql`jsonb_set(${settings}, '{brandColor}', to_jsonb(${change.brandColor}::text))`;
  }
  if (change.pushPrivacy !== undefined) {
    settings = sql`${settings} || jsonb_build_object('push',
      (CASE WHEN jsonb_typeof(${tenants.settings}->'push') = 'object'
        THEN ${tenants.settings}->'push' ELSE '{}'::jsonb END)
      || jsonb_build_object('privacyMode', ${change.pushPrivacy}::boolean))`;
  }
  if (change.slaMinutes !== undefined) {
    // S3-16a: null is stored as JSON null (SLA off), not a missing key.
    settings = sql`${settings} || jsonb_build_object('inbox',
      (CASE WHEN jsonb_typeof(${tenants.settings}->'inbox') = 'object'
        THEN ${tenants.settings}->'inbox' ELSE '{}'::jsonb END)
      || jsonb_build_object('slaMinutes', ${change.slaMinutes}::int))`;
  }
  if (change.consentTextVersion !== undefined) {
    // S3-12b: other keys of `clinical` survive; a malformed container is replaced.
    settings = sql`${settings} || jsonb_build_object('clinical',
      (CASE WHEN jsonb_typeof(${tenants.settings}->'clinical') = 'object'
        THEN ${tenants.settings}->'clinical' ELSE '{}'::jsonb END)
      || jsonb_build_object('consentTextVersion', ${change.consentTextVersion}::text))`;
  }
  await tx
    .update(tenants)
    .set({
      ...(change.name === undefined ? {} : { name: change.name }),
      ...(change.brandColor === undefined &&
      change.pushPrivacy === undefined &&
      change.slaMinutes === undefined &&
      change.consentTextVersion === undefined
        ? {}
        : { settings }),
    })
    .where(eq(tenants.id, tenantId));
}

/**
 * Sets (key, verified type, icon-set version) or clears the logo and its icon version together; the
 * other settings keys are untouched.
 */
export async function setTenantLogo(
  tx: Tx,
  tenantId: string,
  logo: { key: string; contentType: string; iconVersion: string } | null,
): Promise<void> {
  const base = sql`coalesce(${tenants.settings}, '{}'::jsonb)`;
  await tx
    .update(tenants)
    .set({
      settings:
        logo === null
          ? sql`${base} - 'logoKey' - 'logoContentType' - 'logoIconVersion'`
          : sql`jsonb_set(jsonb_set(jsonb_set(${base}, '{logoKey}', to_jsonb(${logo.key}::text)), '{logoContentType}', to_jsonb(${logo.contentType}::text)), '{logoIconVersion}', to_jsonb(${logo.iconVersion}::text))`,
    })
    .where(eq(tenants.id, tenantId));
}

/** Only the icon-set version of the stored logo (a colour refresh); the other keys are untouched. */
export async function setTenantLogoIcons(
  tx: Tx,
  tenantId: string,
  iconVersion: string,
): Promise<void> {
  await tx
    .update(tenants)
    .set({
      settings: sql`jsonb_set(coalesce(${tenants.settings}, '{}'::jsonb), '{logoIconVersion}', to_jsonb(${iconVersion}::text))`,
    })
    .where(eq(tenants.id, tenantId));
}
