// Platform figures on the tenant list (S3-00e2). Only subscription counters and the channel health
// overview the spa_platform API already returns: no staff, customer or message data. The tenant
// list has no total, so `complete` says whether every page is loaded; a partial count is never a
// platform total.
import type { components } from '@/lib/api/schema';

type Summary = components['schemas']['PlatformTenantSummaryDto'];
type Overview = components['schemas']['PlatformChannelHealthOverviewDto'];

export interface TenantFigures {
  total: number;
  active: number;
  suspended: number;
  branches: number;
  complete: boolean;
}

export function tenantFigures(items: readonly Summary[], complete: boolean): TenantFigures {
  let active = 0;
  let branches = 0;
  for (const s of items) {
    if (s.status === 'active') active += 1;
    if (s.subscription) branches += s.subscription.usedBranches;
  }
  return { total: items.length, active, suspended: items.length - active, branches, complete };
}

/** Stable = connected and not unconfirmed (an unconfirmed account is `connected` too). */
export function zaloFigures(
  overview: Overview | undefined,
): { stable: number; total: number } | null {
  if (overview === undefined) return null;
  return {
    stable: Math.max(0, overview.byState.connected - overview.unconfirmed),
    total: overview.total,
  };
}
