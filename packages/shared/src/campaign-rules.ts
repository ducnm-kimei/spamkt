// S6-05b: pure campaign protection rules (decisions 42, 45; Q-55). No clock, IO or DB; UTC ms.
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
] as const;
export type CampaignSkipReason = (typeof CAMPAIGN_SKIP_REASONS)[number];
export type CampaignDeferReason = 'outside_window' | 'window_closed' | 'unfriended_quota';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const WINDOW_CLOSED_RETRY_MS = 3_600_000;
export const UNFRIENDED_LIMIT = { perHour: 150, perDay: 100_000 } as const; // Owner 16/12/2026: raised from 3/25; no daily cap in practice.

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

export interface RecipientInput {
  now: number;
  rules: CampaignRules;
  merged: boolean;
  hasThread: boolean;
  optedOut: boolean;
  conversationStatuses: readonly string[];
  lastContactAt: number | null;
  queuedAtTimes: readonly number[];
  unfriended?: { recentSendsMs: readonly number[]; perHour?: number; perDay?: number };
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
  if (input.conversationStatuses.some((s) => s === 'new' || s === 'open'))
    return skip('open_conversation');
  if (input.lastContactAt !== null && input.lastContactAt >= now - DAY_MS)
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
  if (input.unfriended) {
    const perHour = Math.min(
      input.unfriended.perHour ?? UNFRIENDED_LIMIT.perHour,
      UNFRIENDED_LIMIT.perHour,
    );
    const perDay = Math.min(
      input.unfriended.perDay ?? UNFRIENDED_LIMIT.perDay,
      UNFRIENDED_LIMIT.perDay,
    );
    const sorted = [...input.unfriended.recentSendsMs].sort((a, b) => a - b);
    const h = quotaUntil(sorted, now, HOUR_MS, perHour);
    const d = quotaUntil(sorted, now, DAY_MS, perDay);
    if (h !== null || d !== null) {
      return { action: 'defer', until: Math.max(h ?? 0, d ?? 0), reason: 'unfriended_quota' };
    }
  }
  return { action: 'send' };
}
