// S6-05b: pure campaign protection rules (decisions 42, 45; Q-55). No clock, IO or DB; UTC ms.
import { z } from 'zod';
import { localDateTimeToUtcMs, parseHm, utcMsToLocal } from './booking-time.ts';
import type { CampaignRules } from './campaign-settings.ts';

export const CAMPAIGN_SKIP_REASONS = [
  'opted_out',
  'frequency_cap',
  'open_conversation',
  'recent_contact',
  'no_thread',
  'merged',
  'channel_removed',
  'campaign_cancelled',
  'audience_changed',
  'link_unavailable',
  'campaign_completed',
  'send_expired',
  // Phone lookup (lookupUnknown): no Zalo on the phone, it is another customer's, or no answer.
  'zalo_not_found',
  'zalo_conflict',
  'lookup_failed',
  // Zalo says the recipient's account is deactivated.
  'zalo_account_disabled',
] as const;
/** `accountStatus` Zalo gives a deactivated account (seen with send code 126, 01/01/2027). */
export const ZALO_ACCOUNT_DISABLED_STATUS = 3;
export type CampaignSkipReason = (typeof CAMPAIGN_SKIP_REASONS)[number];
export type CampaignDeferReason =
  'outside_window' | 'window_closed' | 'unfriended_quota' | 'friend_quota';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const WINDOW_CLOSED_RETRY_MS = 3_600_000;
/** Campaign messages an hour on one Zalo account, friends and strangers together (owner 16/12/2026). */
export const CAMPAIGN_SENDS_PER_HOUR = 150;
/** Owner 30/12/2026: Zalo refuses quick sends to strangers (code 127, SPAM_BY_SPEED), so a customer
 * who is not a friend of the sending account gets one message every 5 minutes; no daily cap. */
export const UNFRIENDED_LIMIT = { perHour: 12, perDay: 100_000, minGapMs: 300_000 } as const;
/** Friends get the rest of the hour, so they never use up the strangers' turns. */
export const FRIEND_LIMIT = {
  perHour: CAMPAIGN_SENDS_PER_HOUR - UNFRIENDED_LIMIT.perHour,
  perDay: 100_000,
} as const;

const toMin = (hm: string): number => parseHm(hm);

/** Tighter of snapshot and current; an empty intersection is kept as is. */
export function effectiveRules(
  snapshot: CampaignRules | null,
  current: CampaignRules,
): CampaignRules {
  if (!snapshot) return current;
  return {
    sendWindowStart:
      toMin(snapshot.sendWindowStart) >= toMin(current.sendWindowStart)
        ? snapshot.sendWindowStart
        : current.sendWindowStart,
    sendWindowEnd:
      toMin(snapshot.sendWindowEnd) <= toMin(current.sendWindowEnd)
        ? snapshot.sendWindowEnd
        : current.sendWindowEnd,
    maxPerCustomer7d: Math.min(snapshot.maxPerCustomer7d, current.maxPerCustomer7d),
    autoPauseErrorPct: Math.min(snapshot.autoPauseErrorPct, current.autoPauseErrorPct),
  };
}

export function isInSendWindow(
  now: number,
  start: string,
  end: string,
  timeZone?: string,
): boolean {
  const s = toMin(start);
  const e = toMin(end);
  if (s >= e) return false;
  const m = utcMsToLocal(now, timeZone).minutes;
  return m >= s && m < e;
}

/** `start` today (local) if still ahead, otherwise `start` on the next local day. */
export function nextWindowStart(now: number, start: string, timeZone?: string): number {
  const local = utcMsToLocal(now, timeZone);
  const s = toMin(start);
  let date = local.date;
  if (local.minutes >= s) {
    const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
    date = new Date(Date.UTC(y, mo - 1, d + 1)).toISOString().slice(0, 10);
  }
  return localDateTimeToUtcMs(date, s, timeZone);
}

/**
 * Owner 25/12/2026: per-campaign choices of a broadcast that lift three protections. All false (the
 * default) keeps every protection. Opt-out, the weekly cap, the window and the quota never lift.
 */
export const campaignAudienceOptionsSchema = z
  .strictObject({
    /** Also customers without a written thread, when their Zalo uid on the account is known. */
    messageFirst: z.boolean(),
    includeOpenConversations: z.boolean(),
    includeRecentContacts: z.boolean(),
    /** With messageFirst: also customers known only by phone; the feed looks their Zalo up, at most
     * BACKGROUND_LOOKUPS_PER_HOUR an hour on the sending account. */
    lookupUnknown: z.boolean(),
  })
  .refine((o) => o.messageFirst || !o.lookupUnknown, {
    message: 'lookupUnknown needs messageFirst',
  });
export type CampaignAudienceOptions = z.infer<typeof campaignAudienceOptionsSchema>;
export const CAMPAIGN_AUDIENCE_DEFAULTS: CampaignAudienceOptions = {
  messageFirst: false,
  includeOpenConversations: false,
  includeRecentContacts: false,
  lookupUnknown: false,
};

export interface RecipientInput {
  now: number;
  rules: CampaignRules;
  merged: boolean;
  /** A thread to send in, or (messageFirst) one that can be opened. */
  hasThread: boolean;
  options?: CampaignAudienceOptions;
  optedOut: boolean;
  /** The Zalo account the message would go to is deactivated. */
  accountDisabled?: boolean;
  conversationStatuses: readonly string[];
  lastContactAt: number | null;
  queuedAtTimes: readonly number[];
  /** The account's recent campaign sends to the same group (friends or strangers) as this customer. */
  quota?: {
    friend: boolean;
    recentSendsMs: readonly number[];
    perHour?: number;
    perDay?: number;
  };
}

export type RecipientDecision =
  | { action: 'send' }
  | { action: 'skip'; reason: CampaignSkipReason }
  | { action: 'defer'; until: number; reason: CampaignDeferReason };

const skip = (reason: CampaignSkipReason): RecipientDecision => ({ action: 'skip', reason });

/** Time at which one more send fits under `limit` sends within `span`, or null if it fits now. */
function quotaUntil(
  sorted: readonly number[],
  now: number,
  span: number,
  limit: number,
): number | null {
  const inside = sorted.filter((t) => t > now - span);
  if (inside.length < limit) return null;
  return inside[inside.length - limit]! + span;
}

export function decideRecipient(input: RecipientInput): RecipientDecision {
  const { now, rules } = input;
  if (input.merged) return skip('merged');
  if (!input.hasThread) return skip('no_thread');
  if (input.optedOut) return skip('opted_out');
  if (input.accountDisabled) return skip('zalo_account_disabled');
  const options = input.options ?? CAMPAIGN_AUDIENCE_DEFAULTS;
  if (
    !options.includeOpenConversations &&
    input.conversationStatuses.some((s) => s === 'new' || s === 'open')
  )
    return skip('open_conversation');
  if (
    !options.includeRecentContacts &&
    input.lastContactAt !== null &&
    input.lastContactAt >= now - DAY_MS
  )
    return skip('recent_contact');
  const weekAgo = now - 7 * DAY_MS;
  if (input.queuedAtTimes.filter((t) => t >= weekAgo).length >= rules.maxPerCustomer7d) {
    return skip('frequency_cap');
  }
  if (toMin(rules.sendWindowStart) >= toMin(rules.sendWindowEnd)) {
    return { action: 'defer', until: now + WINDOW_CLOSED_RETRY_MS, reason: 'window_closed' };
  }
  if (!isInSendWindow(now, rules.sendWindowStart, rules.sendWindowEnd)) {
    return {
      action: 'defer',
      until: nextWindowStart(now, rules.sendWindowStart),
      reason: 'outside_window',
    };
  }
  if (input.quota) {
    const { friend } = input.quota;
    const limit = friend ? FRIEND_LIMIT : UNFRIENDED_LIMIT;
    const perHour = Math.min(input.quota.perHour ?? limit.perHour, limit.perHour);
    const perDay = Math.min(input.quota.perDay ?? limit.perDay, limit.perDay);
    const sorted = [...input.quota.recentSendsMs].sort((a, b) => a - b);
    const g = friend ? null : quotaUntil(sorted, now, UNFRIENDED_LIMIT.minGapMs, 1);
    const h = quotaUntil(sorted, now, HOUR_MS, perHour);
    const d = quotaUntil(sorted, now, DAY_MS, perDay);
    if (g !== null || h !== null || d !== null) {
      return {
        action: 'defer',
        until: Math.max(g ?? 0, h ?? 0, d ?? 0),
        reason: friend ? 'friend_quota' : 'unfriended_quota',
      };
    }
  }
  return { action: 'send' };
}
