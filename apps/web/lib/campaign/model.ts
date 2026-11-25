// Campaign list: pure helpers. Display only; the API scopes the list and enforces the plan.
import { CAMPAIGN_STATUSES, type CampaignStatus } from '@spamkt/shared';
import type { components } from '@/lib/api/schema';
import type { Me } from '@/lib/auth/use-me';

export type Campaign = components['schemas']['CampaignDto'];

export const KIND_TABS = ['tat-ca', 'broadcast', 'su-kien', 'drip', 'tai-kich-hoat'] as const;
export type KindTab = (typeof KIND_TABS)[number];
export const ENABLED_KINDS: readonly KindTab[] = ['tat-ca', 'broadcast'];

export function parseKind(raw: string | null): KindTab {
  const found = KIND_TABS.find((kind) => kind === raw);
  return found !== undefined && ENABLED_KINDS.includes(found) ? found : 'tat-ca';
}

export function parseStatus(raw: string | null): CampaignStatus | null {
  return CAMPAIGN_STATUSES.find((status) => status === raw) ?? null;
}

export const STATUS_TONE: Record<
  CampaignStatus,
  'brand' | 'success' | 'warning' | 'danger' | 'neutral'
> = {
  draft: 'neutral',
  pending_approval: 'warning',
  scheduled: 'brand',
  running: 'success',
  paused: 'warning',
  auto_paused: 'warning',
  completed: 'success',
  cancelled: 'neutral',
  rejected: 'danger',
};

export function countsOf(c: Pick<Campaign, 'recipientCounts'>) {
  const { pending, queued, sent, failed, skipped } = c.recipientCounts;
  return {
    expected: pending + queued + sent + failed + skipped,
    sent,
    failed,
    skipped,
    waiting: pending + queued,
  };
}

export type PauseNotice = {
  key: 'error_rate' | 'error_rate_plain' | 'channel_down' | 'tenant_suspended';
  pct?: number;
};

export function pauseNotice(c: Pick<Campaign, 'status' | 'pauseReason' | 'rulesSnapshot'>) {
  if (c.status !== 'auto_paused' || c.pauseReason === null) return null;
  if (c.pauseReason === 'error_rate') {
    const pct = c.rulesSnapshot?.autoPauseErrorPct;
    return typeof pct === 'number' && Number.isFinite(pct)
      ? ({ key: 'error_rate', pct } satisfies PauseNotice)
      : ({ key: 'error_rate_plain' } satisfies PauseNotice);
  }
  if (c.pauseReason === 'channel_down') return { key: 'channel_down' } satisfies PauseNotice;
  if (c.pauseReason === 'tenant_suspended')
    return { key: 'tenant_suspended' } satisfies PauseNotice;
  return null;
}

export function branchNameOf(me: Pick<Me, 'branches'>, branchId: string): string | null {
  return me.branches.find((branch) => branch.id === branchId)?.name ?? null;
}
