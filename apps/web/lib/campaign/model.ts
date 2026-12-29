// Campaign list: pure helpers. Display only; the API scopes the list and enforces the plan.
import {
  CAMPAIGN_ERROR_CODES,
  CAMPAIGN_RECIPIENT_VIEW_STATUSES,
  CAMPAIGN_SKIP_REASONS,
  CAMPAIGN_STATUSES,
  isEditableCampaignStatus,
  sendErrorCodeSchema,
  type CampaignRecipientViewStatus,
  type CampaignStatus,
} from '@spamkt/shared';
import { ApiError } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { can, type Me } from '@/lib/auth/use-me';
import { kindSelectable } from './continuous';
import { confirmMode } from './wizard';

export type Campaign = components['schemas']['CampaignDto'];

export const KIND_TABS = ['tat-ca', 'broadcast', 'su-kien', 'drip', 'tai-kich-hoat'] as const;
export type KindTab = (typeof KIND_TABS)[number];
export const TAB_KIND = {
  broadcast: 'broadcast',
  'su-kien': 'event',
  drip: 'drip',
  'tai-kich-hoat': 'reactivation',
} as const;

export function kindTabEnabled(tab: KindTab): boolean {
  return tab === 'tat-ca' || kindSelectable(TAB_KIND[tab]);
}

export function parseKind(raw: string | null): KindTab {
  const found = KIND_TABS.find((kind) => kind === raw);
  return found !== undefined && kindTabEnabled(found) ? found : 'tat-ca';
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
  const { pending, queued, sent, unknown, failed, skipped } = c.recipientCounts;
  return {
    expected: pending + queued + sent + unknown + failed + skipped,
    sent,
    unknown,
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
type ReviewCampaign = Pick<Campaign, 'status' | 'branchId' | 'createdBy'>;

export function campaignCovers(
  me: Pick<Me, 'permissions'>,
  key: 'campaign.create' | 'campaign.approve',
  branchId: string,
): boolean {
  const scope = me.permissions[key];
  return scope?.all === true || (scope?.branchIds.includes(branchId) ?? false);
}

export function reportAllowed(me: Pick<Me, 'permissions'>, branchId: string): boolean {
  return (
    campaignCovers(me, 'campaign.create', branchId) ||
    campaignCovers(me, 'campaign.approve', branchId)
  );
}

export function canEdit(
  c: Pick<Campaign, 'status' | 'branchId'>,
  me: Pick<Me, 'permissions'>,
): boolean {
  return isEditableCampaignStatus(c.status) && campaignCovers(me, 'campaign.create', c.branchId);
}

export function canSubmit(c: ReviewCampaign, me: Actor): boolean {
  return (
    (c.status === 'draft' || c.status === 'rejected') &&
    campaignCovers(me, 'campaign.create', c.branchId)
  );
}

export function canSchedule(
  c: ReviewCampaign,
  me: Actor,
  settings: { approvalRequired: boolean } | null,
): boolean {
  return (
    (c.status === 'draft' || c.status === 'rejected') &&
    confirmMode(me, settings, c.branchId) === 'schedule'
  );
}

export function canDecide(
  c: ReviewCampaign,
  me: Actor,
  settings: { approvalRequired: boolean } | null,
): boolean {
  return (
    c.status === 'pending_approval' &&
    c.createdBy !== me.user.id &&
    confirmMode(me, settings, c.branchId) === 'schedule'
  );
}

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

export function canCancel(c: Pick<Campaign, 'status'>, me: Actor): boolean {
  return (
    c.status !== 'completed' &&
    c.status !== 'cancelled' &&
    (can(me, 'campaign.create') || can(me, 'campaign.approve'))
  );
}

export type GuardrailItem = {
  key:
    | 'window'
    | 'perCustomer'
    | 'openConversation'
    | 'openOnly'
    | 'recentOnly'
    | 'optOut'
    | 'unfriended'
    | 'autoPause';
  params: Record<string, string | number>;
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function guardrailItems(
  rules: Campaign['rulesSnapshot'],
  options: Campaign['audienceOptions'] = undefined,
): GuardrailItem[] {
  if (!rules) return [];
  const items: GuardrailItem[] = [];
  const { sendWindowStart: start, sendWindowEnd: end } = rules;
  if (typeof start === 'string' && typeof end === 'string' && HHMM.test(start) && HHMM.test(end))
    items.push({ key: 'window', params: { start, end } });
  const n = rules.maxPerCustomer7d;
  if (typeof n === 'number' && Number.isFinite(n))
    items.push({ key: 'perCustomer', params: { n } });
  // A protection the campaign lifts is not listed as one.
  const open = options?.includeOpenConversations !== true;
  const recent = options?.includeRecentContacts !== true;
  if (open || recent)
    items.push({
      key: open && recent ? 'openConversation' : open ? 'openOnly' : 'recentOnly',
      params: {},
    });
  items.push({ key: 'optOut', params: {} }, { key: 'unfriended', params: {} });
  const pct = rules.autoPauseErrorPct;
  if (typeof pct === 'number' && Number.isFinite(pct))
    items.push({ key: 'autoPause', params: { pct } });
  return items;
}

export function historyActor(
  actorUserId: string | null,
  meId: string,
): 'system' | 'self' | 'staff' {
  if (actorUserId === null) return 'system';
  return actorUserId === meId ? 'self' : 'staff';
}

const HISTORY_REASONS = [
  'manual',
  'error_rate',
  'channel_down',
  'tenant_suspended',
  'completed',
] as const;
export type HistoryReasonKey = (typeof HISTORY_REASONS)[number];

export function historyReasonKey(code: string | null): HistoryReasonKey | null {
  return HISTORY_REASONS.find((reason) => reason === code) ?? null;
}

const START_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

// dd/MM HH:mm in Asia/Ho_Chi_Minh; "—" when missing or invalid.
export function formatCampaignTime(iso: string | null): string {
  if (iso === null) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const part = (type: string) =>
    START_FORMAT.formatToParts(date).find((p) => p.type === type)?.value ?? '';
  return `${part('day')}/${part('month')} ${part('hour')}:${part('minute')}`;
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

export type DetailTab = 'tong-quan' | 'nguoi-nhan' | 'phan-hoi';
export function parseDetailTab(raw: string | null): DetailTab {
  return raw === 'nguoi-nhan' || raw === 'phan-hoi' ? raw : 'tong-quan';
}

export type CampaignRecipient = components['schemas']['CampaignRecipientDto'];

export const RECIPIENT_STATUS_TONE: Record<
  CampaignRecipientViewStatus,
  'brand' | 'success' | 'warning' | 'danger' | 'neutral'
> = {
  pending: 'neutral',
  queued: 'brand',
  sent: 'success',
  failed: 'danger',
  skipped: 'warning',
  unknown: 'warning',
};
export { CAMPAIGN_RECIPIENT_VIEW_STATUSES };

export const RECIPIENT_REASON_CODES: readonly string[] = [
  ...new Set<string>([...CAMPAIGN_SKIP_REASONS, ...sendErrorCodeSchema.options]),
];

export function recipientName(
  r: Pick<CampaignRecipient, 'name' | 'shortId'>,
): { kind: 'name'; value: string } | { kind: 'short'; shortId: string } {
  return r.name !== null && r.name !== ''
    ? { kind: 'name', value: r.name }
    : { kind: 'short', shortId: r.shortId };
}

// Raw codes are never shown: an unknown code maps to the generic label.
export function recipientReasonKey(
  r: Pick<CampaignRecipient, 'status' | 'reasonCode'>,
): string | null {
  const code = r.reasonCode;
  if (code === null) return null;
  if (r.status === 'skipped') {
    return (CAMPAIGN_SKIP_REASONS as readonly string[]).includes(code)
      ? `skip.${code}`
      : 'skip.unknown';
  }
  if (r.status === 'failed') {
    return (sendErrorCodeSchema.options as readonly string[]).includes(code)
      ? `error.${code}`
      : 'error.unknown';
  }
  return null;
}
