// S7-04a; US-CMP-17, US-CMP-19; Q-59, Q-69; pure: no clock, IO or DB. All instants are UTC ms.
import { localDateTimeToUtcMs, utcMsToLocal } from './booking-time.ts';
import type { CampaignRecipientStatus } from './campaign-api.ts';
import {
  DAY_MS,
  HOUR_MS,
  decideRecipient,
  type CampaignDeferReason,
  type CampaignSkipReason,
  type RecipientInput,
} from './campaign-rules.ts';

export const STEP_MAX_LATE_MS = DAY_MS;
export const CAMPAIGN_MAX_DURATION_DAYS = 90;

/** Local calendar-hour slot for the continuous campaign scheduler. */
export function campaignTickSlot(ms: number): string {
  const local = utcMsToLocal(ms);
  const hour = String(Math.floor(local.minutes / 60)).padStart(2, '0');
  return `${local.date}T${hour}`;
}

/** Parses a local hourly slot and verifies it round-trips through the configured time zone. */
export function campaignTickSlotStart(slot: string): number {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})$/.exec(slot);
  if (match === null) throw new RangeError(`invalid campaign tick slot: ${slot}`);
  const hour = Number(match[2]);
  if (hour > 23) throw new RangeError(`invalid campaign tick hour: ${slot}`);
  const start = localDateTimeToUtcMs(match[1]!, hour * 60);
  if (campaignTickSlot(start) !== slot) throw new RangeError(`invalid campaign tick slot: ${slot}`);
  return start;
}

export function nextCampaignTickSlot(slot: string): string {
  return campaignTickSlot(campaignTickSlotStart(slot) + HOUR_MS);
}

export function stepDueAt(
  baseAt: number,
  delay: { delayMinutes?: number; delayDays?: number },
): number {
  if (!Number.isFinite(baseAt)) throw new RangeError('baseAt must be finite');
  const minutes = delay.delayMinutes ?? 0;
  const days = delay.delayDays ?? 0;
  if (!Number.isInteger(minutes) || minutes < 0 || !Number.isInteger(days) || days < 0) {
    throw new RangeError('delays must be non-negative integers');
  }
  return baseAt + minutes * 60_000 + days * DAY_MS;
}

export type CampaignEndDateResult =
  { ok: true } | { ok: false; code: 'END_DATE_REQUIRED' | 'END_DATE_INVALID' };

export function checkCampaignEndDate(input: {
  activationAt: number;
  startsAt: number;
  endsAt: number | null;
}): CampaignEndDateResult {
  const { activationAt, startsAt, endsAt } = input;
  if (!Number.isFinite(activationAt) || !Number.isFinite(startsAt)) {
    throw new RangeError('activationAt and startsAt must be finite');
  }
  if (endsAt === null) return { ok: false, code: 'END_DATE_REQUIRED' };
  if (
    !Number.isFinite(endsAt) ||
    endsAt <= startsAt ||
    endsAt <= activationAt ||
    endsAt - activationAt > CAMPAIGN_MAX_DURATION_DAYS * DAY_MS
  ) {
    return { ok: false, code: 'END_DATE_INVALID' };
  }
  return { ok: true };
}

export type StepSendDecision =
  | { action: 'send' }
  | { action: 'skip'; reason: CampaignSkipReason | 'expired' }
  | { action: 'defer'; until: number; reason: CampaignDeferReason | 'not_due' };

/** Callers set sameLocalDayOnly for step 1 of a birthday entry (Q-62: never send a missed birthday late). */
export function decideStepSend(
  input: RecipientInput & { dueAt: number; sameLocalDayOnly: boolean },
): StepSendDecision {
  const { now, dueAt, sameLocalDayOnly } = input;
  if (!Number.isFinite(now) || !Number.isFinite(dueAt)) {
    throw new RangeError('now and dueAt must be finite');
  }
  if (now < dueAt) return { action: 'defer', until: dueAt, reason: 'not_due' };
  const decision = decideRecipient(input);
  if (decision.action === 'skip') return decision;
  const at = decision.action === 'send' ? now : decision.until;
  if (
    at > dueAt + STEP_MAX_LATE_MS ||
    (sameLocalDayOnly && utcMsToLocal(at).date !== utcMsToLocal(dueAt).date)
  ) {
    return { action: 'skip', reason: 'expired' };
  }
  return decision;
}

export type NextStepPlan =
  { action: 'wait' } | { action: 'complete' } | { action: 'create'; stepNo: number; dueAt: number };

/** Enrolment stop rules are the caller's job and run first. */
export function planNextStep(input: {
  previous: { stepNo: number; status: CampaignRecipientStatus; dueAt: number };
  steps: readonly { delayDays: number }[];
}): NextStepPlan {
  const { previous, steps } = input;
  if (!Number.isInteger(previous.stepNo) || previous.stepNo < 1) {
    throw new RangeError('stepNo must be an integer >= 1');
  }
  if (previous.status === 'pending' || previous.status === 'queued') return { action: 'wait' };
  if (previous.stepNo >= steps.length) return { action: 'complete' };
  return {
    action: 'create',
    stepNo: previous.stepNo + 1,
    dueAt: stepDueAt(previous.dueAt, { delayDays: steps[previous.stepNo]!.delayDays }),
  };
}
