// S28-06; owner decision 22/12/2026: past-due rules. Pure: the caller passes the clock.
import { SYSTEM_PAST_DUE_TRANSITIONS } from './appointment-status.ts';
import { localDayUtcRange, utcMsToLocal } from './booking-time.ts';

/** Start (UTC ms) of the current Asia/Ho_Chi_Minh day. */
export function pastDueCutoffMs(nowMs: number): number {
  return localDayUtcRange(utcMsToLocal(nowMs).date)[0];
}

/** True when a still-open appointment belongs to a day before today; `proposed` uses the new time. */
export function isPastDue(
  a: { status: string; startsAtMs: number; proposedStartsAtMs?: number | null },
  nowMs: number,
): boolean {
  if (!Object.hasOwn(SYSTEM_PAST_DUE_TRANSITIONS, a.status)) return false;
  const mark = a.status === 'proposed' ? (a.proposedStartsAtMs ?? a.startsAtMs) : a.startsAtMs;
  return mark < pastDueCutoffMs(nowMs);
}
