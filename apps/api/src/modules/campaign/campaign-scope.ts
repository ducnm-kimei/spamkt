// S6-07a; CLAUDE.md invariants 1, 2. Campaign permission and scope helpers.
import { type EffectivePermissions, planHasCampaign, scopeOf } from '@spamkt/shared';
import { or, type SQL, sql } from 'drizzle-orm';
import { campaigns, segments } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { requireAny } from '../booking/booking-access.js';
import { customerAccessOf, customerScopeWhere } from '../customer/customer-scope.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { scopePredicate, type ScopedResource } from '../rbac/scope-sql.js';

export const requireCampaignCreate = (p: EffectivePermissions): void =>
  requireAny(p, ['campaign.create']);

export const requireCampaignView = (p: EffectivePermissions): void =>
  requireAny(p, ['campaign.create', 'campaign.approve']);

type CampaignKey = 'campaign.create' | 'campaign.approve';

/** Pure: spa-wide (null) needs `all`; a branch needs `all` or the branch in the set. */
export function keyCovers(
  p: EffectivePermissions,
  key: CampaignKey,
  branchId: string | null,
): boolean {
  const scope = scopeOf(p, key);
  if (scope === undefined) return false;
  if (scope.all) return true;
  if (branchId === null) return false;
  const id = branchId.toLowerCase();
  return scope.branchIds.some((b) => b.toLowerCase() === id);
}

/**
 * Pure: may this user approve the campaign now. Mirrors the transition service: covers the branch,
 * is not the creator, and with approval required needs the spa-wide `all` scope.
 */
export function campaignApproverMay(
  p: EffectivePermissions,
  userId: string,
  row: { branchId: string; createdBy: string | null },
  approvalRequired: boolean,
): boolean {
  if (!keyCovers(p, 'campaign.approve', row.branchId)) return false;
  if (row.createdBy !== null && row.createdBy.toLowerCase() === userId.toLowerCase()) return false;
  return !approvalRequired || scopeOf(p, 'campaign.approve')?.all === true;
}

/** The rejection reason is shown only to the campaign's creator or an approver of its branch. */
export function withVisibleRejection<
  T extends { createdBy: string | null; branchId: string; rejectionReason: string | null },
>(p: EffectivePermissions, userId: string, row: T): T {
  const creator = row.createdBy !== null && row.createdBy.toLowerCase() === userId.toLowerCase();
  return creator || keyCovers(p, 'campaign.approve', row.branchId)
    ? row
    : { ...row, rejectionReason: null };
}

export const campaignBranchCovered = (p: EffectivePermissions, branchId: string | null): boolean =>
  keyCovers(p, 'campaign.create', branchId);

/** Campaigns a creator or approver may read; renders "campaigns"."branch_id": never alias campaigns. */
export function campaignViewWhere(p: EffectivePermissions, userId: string): SQL {
  const parts = (['campaign.create', 'campaign.approve'] as const).flatMap((key) => {
    const scope = scopeOf(p, key);
    return scope === undefined
      ? []
      : [scopePredicate({ branchId: campaigns.branchId }, { userId, scope })];
  });
  return parts.length === 0 ? sql`false` : sql`(${or(...parts)!})`;
}

const SEGMENT_RESOURCE: ScopedResource = { branchId: segments.branchId };
export const segmentScopeWhere = (p: EffectivePermissions, userId: string) =>
  scopePredicate(SEGMENT_RESOURCE, { userId, scope: scopeOf(p, 'campaign.create') });

/**
 * S15-08b (ADR 0003 M11): every id is an `active` account of the tenant (RLS) linked through
 * channel_account_branches to at least one `active` branch in the caller's campaign.create scope
 * (`all`: any branch). One query; false without the permission or for an empty/duplicate list.
 */
export async function selectableAccounts(
  tx: Tx,
  p: EffectivePermissions,
  ids: readonly string[],
): Promise<boolean> {
  const scope = scopeOf(p, 'campaign.create');
  if (scope === undefined || ids.length === 0) return false;
  const inScope = scope.all
    ? sql``
    : sql`AND cab.branch_id = ANY(${sql.param([...scope.branchIds])}::uuid[])`;
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(DISTINCT a.id)::int AS n
    FROM channel_accounts a
    WHERE a.id = ANY(${sql.param([...ids])}::uuid[]) AND a.lifecycle = 'active'
      AND EXISTS (SELECT 1 FROM channel_account_branches cab
        JOIN branches br ON br.tenant_id = cab.tenant_id AND br.id = cab.branch_id
          AND br.status = 'active'
        WHERE cab.tenant_id = a.tenant_id AND cab.channel_account_id = a.id ${inScope})`);
  return (rows[0]?.n ?? 0) === ids.length;
}

/**
 * S15-08c (ADR 0003 M11, A13): the customers a campaign may reach are those the creator sees
 * through `customer.view` (none without it). Renders against the unaliased `customers` table:
 * never alias customers where this predicate is used.
 */
export function campaignAudienceWhere(p: EffectivePermissions, userId: string): SQL {
  const scope = scopeOf(p, 'customer.view');
  if (scope === undefined) return sql`false`;
  if (scope.all) return sql`true`;
  return customerScopeWhere(customerAccessOf(p, userId));
}

/**
 * The audience of a stored campaign: its creator's current `customer.view` scope. A creator who no
 * longer exists, is deactivated or lost the permission reaches no customer (never a 401 for the
 * approver or a background job acting on the campaign).
 */
export async function creatorAudienceWhere(tx: Tx, createdBy: string | null): Promise<SQL> {
  if (createdBy === null) return sql`false`;
  const loaded = await loadEffectivePermissions(tx, createdBy);
  return loaded === undefined ? sql`false` : campaignAudienceWhere(loaded.effective, createdBy);
}

/** 403 CAMPAIGN_DISABLED unless the tenant's plan includes the campaign feature. */
export async function requireCampaignEnabled(tx: Tx): Promise<void> {
  const { rows } = await tx.execute<{ features: string[] }>(sql`SELECT p.features
    FROM subscriptions s JOIN plans p ON p.id = s.plan_id
    WHERE s.tenant_id = current_setting('app.tenant_id')::uuid`);
  const row = rows[0];
  if (row === undefined || !planHasCampaign(row.features))
    throw new AppException(403, 'CAMPAIGN_DISABLED');
}
