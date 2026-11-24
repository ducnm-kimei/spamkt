// S6-07a; CLAUDE.md invariants 1, 2. Campaign permission and scope helpers.
import { type EffectivePermissions, planHasCampaign, scopeOf } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { segments } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { requireAny } from '../booking/booking-access.js';
import { scopePredicate, type ScopedResource } from '../rbac/scope-sql.js';

export const requireCampaignCreate = (p: EffectivePermissions): void =>
  requireAny(p, ['campaign.create']);

/** Pure: spa-wide (null) needs `all`; a branch needs `all` or the branch in the set. */
export function campaignBranchCovered(p: EffectivePermissions, branchId: string | null): boolean {
  const scope = scopeOf(p, 'campaign.create');
  if (scope === undefined) return false;
  if (scope.all) return true;
  if (branchId === null) return false;
  const id = branchId.toLowerCase();
  return scope.branchIds.some((b) => b.toLowerCase() === id);
}

const SEGMENT_RESOURCE: ScopedResource = { branchId: segments.branchId };
export const segmentScopeWhere = (p: EffectivePermissions, userId: string) =>
  scopePredicate(SEGMENT_RESOURCE, { userId, scope: scopeOf(p, 'campaign.create') });

/** 403 CAMPAIGN_DISABLED unless the tenant's plan includes the campaign feature. */
export async function requireCampaignEnabled(tx: Tx): Promise<void> {
  const { rows } = await tx.execute<{ features: string[] }>(sql`SELECT p.features
    FROM subscriptions s JOIN plans p ON p.id = s.plan_id
    WHERE s.tenant_id = current_setting('app.tenant_id')::uuid`);
  const row = rows[0];
  if (row === undefined || !planHasCampaign(row.features))
    throw new AppException(403, 'CAMPAIGN_DISABLED');
}
