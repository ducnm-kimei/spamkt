// Campaign list: pure helpers. Display only; the API scopes the list and enforces the plan.
import { CAMPAIGN_ERROR_CODES, CAMPAIGN_STATUSES, type CampaignStatus } from '@spamkt/shared';
import { ApiError } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { can, type Me } from '@/lib/auth/use-me';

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

type Actor = Pick<Me, 'user' | 'permissions'>;

// Show/hide only; the server still answers 403/404/409.
export function canPause(c: Pick<Campaign, 'status'>, me: Actor): boolean {
  return (
    (c.status === 'scheduled' || c.status === 'running') &&
    (can(me, 'campaign.create') || can(me, 'campaign.approve'))
  );
}

export function canResume(
  c: Pick<Campaign, 'status' | 'pausedBy' | 'editedSinceApproval'>,
  me: Actor,
): boolean {
  if (c.editedSinceApproval) return false;
  const approve = can(me, 'campaign.approve');
  if (c.status === 'auto_paused') return approve;
  if (c.status !== 'paused') return false;
  return (
    approve || (can(me, 'campaign.create') && c.pausedBy !== null && c.pausedBy === me.user.id)
  );
}

export type ActionErrorKey =
  'versionConflict' | 'invalidTransition' | 'disabled' | 'forbidden' | 'notFound' | 'generic';

export function actionErrorKey(error: unknown): ActionErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.code === CAMPAIGN_ERROR_CODES.VERSION_CONFLICT) return 'versionConflict';
  if (error.code === CAMPAIGN_ERROR_CODES.INVALID_TRANSITION) return 'invalidTransition';
  if (error.code === CAMPAIGN_ERROR_CODES.CAMPAIGN_DISABLED) return 'disabled';
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'notFound';
  return 'generic';
}
