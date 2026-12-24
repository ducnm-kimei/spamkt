// Super Admin tenant directory reads (S1-16k; US-ADM-03; CLAUDE.md invariants 1 (exception 3), 2
// and 7; Q-14 (a)). Runs inside withPlatform / withPlatformTenant (spa_platform) and reads ONLY the
// directory: tenants (id, slug, name, status, created_at), subscriptions, plans and tenant_domains.
// No customer, message, staff or owner contact data is reachable by this role, so none appears.
// Pages are newest first by id (UUID v7 = creation order); the cursor is the last id of the page.
import {
  type PlatformPlan,
  PLATFORM_PLAN_LIST_MAX,
  type PlatformTenantDetail,
  type PlatformTenantListQuery,
  type PlatformTenantSummary,
  type TenantDomain,
  type TenantSubscription,
  PAGE_LIMIT_DEFAULT,
  quotaWarnings,
} from '@spamkt/shared';
import { and, desc, eq, ilike, lt, or, sql, type SQL } from 'drizzle-orm';
import { plans, subscriptions, tenantDomains, tenants } from '../../../db/schema/index.js';
import type { Tx } from '../../../platform/db/index.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A lower- or upper-case UUID text (path ids and cursors of this module). */
export const isUuid = (v: string): boolean => UUID.test(v);

/** `%`, `_` and `\` of user text are literal in a LIKE pattern. */
const likeEscape = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);

const summaryColumns = {
  id: tenants.id,
  slug: tenants.slug,
  name: tenants.name,
  status: tenants.status,
  createdAt: tenants.createdAt,
  defaultHostname: tenantDomains.hostname,
  planId: subscriptions.planId,
  planCode: plans.code,
  branchQuota: subscriptions.branchQuota,
  userQuota: subscriptions.userQuota,
  usedBranches: subscriptions.usedBranches,
  usedUsers: subscriptions.usedUsers,
};
interface SummaryRow {
  id: string;
  slug: string;
  name: string;
  status: 'active' | 'suspended';
  createdAt: Date;
  defaultHostname: string | null;
  planId: string | null;
  planCode: string | null;
  branchQuota: number | null;
  userQuota: number | null;
  usedBranches: number | null;
  usedUsers: number | null;
}

function toSummary(row: SummaryRow): PlatformTenantSummary {
  const subscription: TenantSubscription | null =
    row.planId === null || row.planCode === null
      ? null
      : {
          planId: row.planId,
          planCode: row.planCode,
          branchQuota: row.branchQuota ?? 0,
          userQuota: row.userQuota ?? 0,
          usedBranches: row.usedBranches ?? 0,
          usedUsers: row.usedUsers ?? 0,
        };
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status,
    defaultHostname: row.defaultHostname,
    subscription,
    createdAt: row.createdAt.toISOString(),
  };
}

const baseQuery = (tx: Tx) =>
  tx
    .select(summaryColumns)
    .from(tenants)
    .leftJoin(subscriptions, eq(subscriptions.tenantId, tenants.id))
    .leftJoin(plans, eq(plans.id, subscriptions.planId))
    .leftJoin(
      tenantDomains,
      and(eq(tenantDomains.tenantId, tenants.id), eq(tenantDomains.isDefault, true)),
    );

/** One page; `cursor` must satisfy isCursorId (the service refuses anything else). */
export async function listTenants(tx: Tx, query: PlatformTenantListQuery) {
  const limit = query.limit ?? PAGE_LIMIT_DEFAULT;
  const conditions: SQL[] = [];
  if (query.status !== undefined) conditions.push(eq(tenants.status, query.status));
  if (query.cursor !== undefined) conditions.push(lt(tenants.id, query.cursor));
  if (query.q !== undefined) {
    const pattern = `%${likeEscape(query.q)}%`;
    const match = or(ilike(tenants.name, pattern), ilike(tenants.slug, pattern));
    if (match) conditions.push(match);
  }
  const rows = await baseQuery(tx)
    .where(and(...conditions))
    .orderBy(desc(tenants.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    items: page.map((r) => toSummary(r)),
    nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
  };
}

export async function listDomains(tx: Tx, tenantId: string): Promise<TenantDomain[]> {
  const rows = await tx
    .select({
      id: tenantDomains.id,
      hostname: tenantDomains.hostname,
      isDefault: tenantDomains.isDefault,
      createdAt: tenantDomains.createdAt,
    })
    .from(tenantDomains)
    .where(eq(tenantDomains.tenantId, tenantId))
    .orderBy(desc(tenantDomains.isDefault), tenantDomains.hostname);
  return rows.map((d) => ({ ...d, createdAt: d.createdAt.toISOString() }));
}

/** The directory detail of one tenant, or undefined when it does not exist. */
export async function getTenantDetail(
  tx: Tx,
  tenantId: string,
): Promise<PlatformTenantDetail | undefined> {
  const [row] = await baseQuery(tx).where(eq(tenants.id, tenantId));
  if (row === undefined) return undefined;
  const summary = toSummary(row);
  return {
    ...summary,
    domains: await listDomains(tx, tenantId),
    warnings: summary.subscription === null ? [] : quotaWarnings(summary.subscription),
  };
}

/**
 * The active plans by code (spa_platform holds SELECT on plans, erd.md §2); at most the hard cap.
 * Bytewise order (`COLLATE "C"`), independent of the server locale.
 */
export async function listActivePlans(tx: Tx): Promise<PlatformPlan[]> {
  const rows = await tx
    .select({
      id: plans.id,
      code: plans.code,
      name: plans.name,
      branchQuota: plans.maxBranches,
      userQuota: plans.maxUsers,
      priceNote: plans.priceNote,
    })
    .from(plans)
    .where(eq(plans.active, true))
    .orderBy(sql`${plans.code} COLLATE "C"`)
    .limit(PLATFORM_PLAN_LIST_MAX);
  return rows.map((r) => ({ ...r, active: true as const }));
}
