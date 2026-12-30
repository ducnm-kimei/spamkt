import { describe, expect, it } from 'vitest';
import { DAY_MS, HOUR_MS, type CampaignSkipReason } from './campaign-rules.ts';
import {
  CAMPAIGN_MAX_DURATION_DAYS,
  STEP_MAX_LATE_MS,
  checkCampaignEndDate,
  decideStepSend,
  planNextStep,
  stepDueAt,
  type CampaignEndDateResult,
  type NextStepPlan,
  type StepSendDecision,
} from './campaign-schedule.ts';

const Z = (d: number, h = 0, m = 0): number => Date.UTC(2026, 10, d, h, m);
const D = Z(10, 3); // 10:00 VN
const A = Z(1);
const RULES = {
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 10,
};
type StepInput = Parameters<typeof decideStepSend>[0];
type StepDelay = Parameters<typeof stepDueAt>[1];
type EndDateInput = Parameters<typeof checkCampaignEndDate>[0];
type NextStepInput = Parameters<typeof planNextStep>[0];
const base: StepInput = {
  now: D,
  dueAt: D,
  sameLocalDayOnly: false,
  rules: RULES,
  merged: false,
  hasThread: true,
  optedOut: false,
  conversationStatuses: [],
  lastContactAt: null,
  queuedAtTimes: [],
};

describe('campaign schedule limits', () => {
  it('allows at most 24 hours of lateness and 90 days of campaign duration', () => {
    expect(STEP_MAX_LATE_MS).toBe(DAY_MS);
    expect(CAMPAIGN_MAX_DURATION_DAYS).toBe(90);
  });
});

describe('stepDueAt', () => {
  it.each<[string, number, StepDelay, number]>([
    ['minutes cross UTC midnight', Z(10, 23, 30), { delayMinutes: 60 }, Z(11, 0, 30)],
    ['1440 minutes add one day', Z(10, 23, 30), { delayMinutes: 1440 }, Z(11, 23, 30)],
    ['days use UTC milliseconds', D, { delayDays: 2 }, D + 2 * DAY_MS],
    [
      'trigger minutes and step days add',
      D,
      { delayMinutes: 60, delayDays: 3 },
      D + 3 * DAY_MS + HOUR_MS,
    ],
    ['omitted delays add nothing', D, {}, D],
    ['explicit zero delays add nothing', D, { delayMinutes: 0, delayDays: 0 }, D],
  ])('%s', (_name, baseAt, delay, expected) => {
    expect(stepDueAt(baseAt, delay)).toBe(expected);
  });

  it.each<[string, number, StepDelay]>([
    ['negative minutes', D, { delayMinutes: -1 }],
    ['fractional minutes', D, { delayMinutes: 1.5 }],
    ['NaN minutes', D, { delayMinutes: NaN }],
    ['infinite minutes', D, { delayMinutes: Infinity }],
    ['negative days', D, { delayDays: -1 }],
    ['fractional days', D, { delayDays: 1.5 }],
    ['NaN days', D, { delayDays: NaN }],
    ['infinite days', D, { delayDays: Infinity }],
    ['NaN base', NaN, {}],
    ['infinite base', Infinity, {}],
    ['negative infinite base', -Infinity, {}],
  ])('rejects %s', (_name, baseAt, delay) => {
    expect(() => stepDueAt(baseAt, delay)).toThrow(RangeError);
  });
});

describe('decideStepSend', () => {
  it.each<[string, Partial<StepInput>, StepSendDecision]>([
    [
      '07:30 VN defers to 08:00',
      { dueAt: Z(11, 0, 30), now: Z(11, 0, 30) },
      { action: 'defer', until: Z(11, 1), reason: 'outside_window' },
    ],
    [
      '06:30 VN defers across UTC midnight',
      { dueAt: Z(11, 23, 30), now: Z(11, 23, 30) },
      { action: 'defer', until: Z(12, 1), reason: 'outside_window' },
    ],
    [
      'a step not due ignores an open conversation',
      { now: D - 1, conversationStatuses: ['open'] },
      { action: 'defer', until: D, reason: 'not_due' },
    ],
    ['a clean due step sends', {}, { action: 'send' }],
    ['exactly 24 hours late sends', { now: D + DAY_MS }, { action: 'send' }],
    ['over 24 hours late expires', { now: D + DAY_MS + 1 }, { action: 'skip', reason: 'expired' }],
    [
      'the next window exactly 24 hours after due is allowed',
      { dueAt: Z(10, 1), now: Z(10, 13) },
      { action: 'defer', until: Z(11, 1), reason: 'outside_window' },
    ],
    [
      'the next window over 24 hours after due expires',
      { dueAt: Z(10, 0, 59), now: Z(10, 13) },
      { action: 'skip', reason: 'expired' },
    ],
    [
      'opt-out takes priority over 48 hours of lateness',
      { now: D + 2 * DAY_MS, optedOut: true },
      { action: 'skip', reason: 'opted_out' },
    ],
    [
      'a birthday step sends within its local day',
      { dueAt: Z(10, 1), now: Z(10, 12, 59), sameLocalDayOnly: true },
      { action: 'send' },
    ],
    [
      'a birthday step expires when the next window is tomorrow',
      { dueAt: Z(10, 1), now: Z(10, 13), sameLocalDayOnly: true },
      { action: 'skip', reason: 'expired' },
    ],
    [
      'a birthday step may defer within its local day',
      {
        dueAt: Z(10, 1),
        now: Z(10, 1),
        sameLocalDayOnly: true,
        rules: { ...RULES, sendWindowStart: '09:00' },
      },
      { action: 'defer', until: Z(10, 2), reason: 'outside_window' },
    ],
    [
      'a birthday step expires at VN midnight before 24 hours elapse',
      { dueAt: Z(10, 1), now: Z(10, 17), sameLocalDayOnly: true },
      { action: 'skip', reason: 'expired' },
    ],
    [
      'a birthday step expires on the next local day at exactly 24 hours',
      { dueAt: Z(10, 1), now: Z(11, 1), sameLocalDayOnly: true },
      { action: 'skip', reason: 'expired' },
    ],
    [
      'a regular step sends on the next local day at exactly 24 hours',
      { dueAt: Z(10, 1), now: Z(11, 1), sameLocalDayOnly: false },
      { action: 'send' },
    ],
    [
      'a closed window retains its one-hour retry',
      { rules: { ...RULES, sendWindowStart: '10:00', sendWindowEnd: '10:00' } },
      { action: 'defer', until: D + HOUR_MS, reason: 'window_closed' },
    ],
    [
      'a closed-window retry beyond 24 hours expires',
      {
        now: D + DAY_MS - 30 * 60_000,
        rules: { ...RULES, sendWindowStart: '10:00', sendWindowEnd: '10:00' },
      },
      { action: 'skip', reason: 'expired' },
    ],
    [
      'an unfriended quota retains the earliest allowed retry',
      { quota: { friend: false, recentSendsMs: [D - 3000, D - 2000, D - 1000], perHour: 3 } },
      { action: 'defer', until: D - 3000 + HOUR_MS, reason: 'unfriended_quota' },
    ],
    [
      'an unfriended quota retry beyond 24 hours expires',
      {
        now: D + DAY_MS - 30 * 60_000,
        quota: {
          friend: false,
          recentSendsMs: Array.from({ length: 3 }, () => D + DAY_MS - 30 * 60_000 - 1000),
          perHour: 3,
        },
      },
      { action: 'skip', reason: 'expired' },
    ],
  ])('%s', (_name, extra, expected) => {
    expect(decideStepSend({ ...base, ...extra })).toEqual(expected);
  });

  it.each([false, true])(
    '00:30 VN stays on its local day (sameLocalDayOnly=%s)',
    (sameLocalDayOnly) => {
      expect(
        decideStepSend({
          ...base,
          dueAt: Z(10, 17, 30),
          now: Z(10, 17, 30),
          sameLocalDayOnly,
        }),
      ).toEqual({ action: 'defer', until: Z(11, 1), reason: 'outside_window' });
    },
  );

  it.each<[Partial<StepInput>, CampaignSkipReason]>([
    [{ merged: true }, 'merged'],
    [{ hasThread: false }, 'no_thread'],
    [{ optedOut: true }, 'opted_out'],
    [{ conversationStatuses: ['open'] }, 'open_conversation'],
    [{ lastContactAt: D - DAY_MS }, 'recent_contact'],
    [{ queuedAtTimes: [D - DAY_MS, D - 2 * DAY_MS] }, 'frequency_cap'],
  ])('preserves the recipient skip reason for %j', (extra, reason) => {
    expect(decideStepSend({ ...base, ...extra })).toEqual({ action: 'skip', reason });
  });

  it.each<[string, Partial<StepInput>]>([
    ['NaN due time', { dueAt: NaN }],
    ['infinite due time', { dueAt: Infinity }],
    ['negative infinite due time', { dueAt: -Infinity }],
    ['NaN now', { now: NaN }],
    ['infinite now', { now: Infinity }],
    ['negative infinite now', { now: -Infinity }],
    ['invalid now before an opt-out check', { now: NaN, optedOut: true }],
  ])('rejects %s', (_name, extra) => {
    expect(() => decideStepSend({ ...base, ...extra })).toThrow(RangeError);
  });
});

describe('checkCampaignEndDate', () => {
  it.each<[string, EndDateInput, CampaignEndDateResult]>([
    [
      'an end is required',
      { activationAt: A, startsAt: A, endsAt: null },
      { ok: false, code: 'END_DATE_REQUIRED' },
    ],
    [
      'exactly 90 days is valid',
      { activationAt: A, startsAt: A, endsAt: A + 90 * DAY_MS },
      { ok: true },
    ],
    [
      '90 days plus 1 ms is invalid',
      { activationAt: A, startsAt: A, endsAt: A + 90 * DAY_MS + 1 },
      { ok: false, code: 'END_DATE_INVALID' },
    ],
    [
      'an end equal to activation is invalid',
      { activationAt: A, startsAt: A, endsAt: A },
      { ok: false, code: 'END_DATE_INVALID' },
    ],
    [
      '1 ms after activation is valid',
      { activationAt: A, startsAt: A, endsAt: A + 1 },
      { ok: true },
    ],
    [
      'an end equal to a future start is invalid',
      { activationAt: A, startsAt: A + 10 * DAY_MS, endsAt: A + 10 * DAY_MS },
      { ok: false, code: 'END_DATE_INVALID' },
    ],
    [
      'a future start retains the activation deadline',
      { activationAt: A, startsAt: A + 10 * DAY_MS, endsAt: A + 90 * DAY_MS },
      { ok: true },
    ],
    [
      'a future start does not extend the 90-day limit',
      { activationAt: A, startsAt: A + 10 * DAY_MS, endsAt: A + 95 * DAY_MS },
      { ok: false, code: 'END_DATE_INVALID' },
    ],
    [
      'an earlier start cannot allow an end at activation',
      { activationAt: A, startsAt: A - DAY_MS, endsAt: A },
      { ok: false, code: 'END_DATE_INVALID' },
    ],
    [
      'an end before the start is invalid',
      { activationAt: A, startsAt: A + 10 * DAY_MS, endsAt: A + DAY_MS },
      { ok: false, code: 'END_DATE_INVALID' },
    ],
    [
      'an end before activation is invalid',
      { activationAt: A, startsAt: A - 2 * DAY_MS, endsAt: A - DAY_MS },
      { ok: false, code: 'END_DATE_INVALID' },
    ],
    [
      'a NaN end is invalid',
      { activationAt: A, startsAt: A, endsAt: NaN },
      { ok: false, code: 'END_DATE_INVALID' },
    ],
    [
      'an infinite end is invalid',
      { activationAt: A, startsAt: A, endsAt: Infinity },
      { ok: false, code: 'END_DATE_INVALID' },
    ],
    [
      'a negative infinite end is invalid',
      { activationAt: A, startsAt: A, endsAt: -Infinity },
      { ok: false, code: 'END_DATE_INVALID' },
    ],
  ])('%s', (_name, input, expected) => {
    expect(checkCampaignEndDate(input)).toEqual(expected);
  });

  it.each<[string, EndDateInput]>([
    ['NaN activation', { activationAt: NaN, startsAt: A, endsAt: A + DAY_MS }],
    ['infinite activation', { activationAt: Infinity, startsAt: A, endsAt: A + DAY_MS }],
    ['negative infinite activation', { activationAt: -Infinity, startsAt: A, endsAt: A + DAY_MS }],
    ['NaN start', { activationAt: A, startsAt: NaN, endsAt: A + DAY_MS }],
    ['infinite start', { activationAt: A, startsAt: Infinity, endsAt: A + DAY_MS }],
    ['negative infinite start', { activationAt: A, startsAt: -Infinity, endsAt: A + DAY_MS }],
    ['invalid activation before a missing end', { activationAt: NaN, startsAt: A, endsAt: null }],
    ['invalid start before a missing end', { activationAt: A, startsAt: NaN, endsAt: null }],
  ])('rejects %s', (_name, input) => {
    expect(() => checkCampaignEndDate(input)).toThrow(RangeError);
  });
});

describe('planNextStep', () => {
  const steps = [{ delayDays: 0 }, { delayDays: 7 }, { delayDays: 18 }] as const;

  it.each(['pending', 'queued'] as const)('waits for a %s step', (status) => {
    expect(planNextStep({ previous: { stepNo: 1, status, dueAt: D }, steps })).toEqual({
      action: 'wait',
    });
  });

  it.each(['sent', 'skipped', 'failed'] as const)('creates step 2 after a %s step', (status) => {
    expect(planNextStep({ previous: { stepNo: 1, status, dueAt: D }, steps })).toEqual({
      action: 'create',
      stepNo: 2,
      dueAt: D + 7 * DAY_MS,
    });
  });

  it.each<[string, NextStepInput, NextStepPlan]>([
    [
      'a skipped step 2 keeps step 3 anchored to its due time',
      { previous: { stepNo: 2, status: 'skipped', dueAt: D + 7 * DAY_MS }, steps },
      { action: 'create', stepNo: 3, dueAt: D + 25 * DAY_MS },
    ],
    [
      'the last sent step completes',
      { previous: { stepNo: 3, status: 'sent', dueAt: D + 25 * DAY_MS }, steps },
      { action: 'complete' },
    ],
    [
      'a sent step beyond the configured steps completes',
      { previous: { stepNo: 4, status: 'sent', dueAt: D + 25 * DAY_MS }, steps },
      { action: 'complete' },
    ],
    [
      'a zero-day next step keeps the same due time',
      {
        previous: { stepNo: 1, status: 'sent', dueAt: D },
        steps: [{ delayDays: 0 }, { delayDays: 0 }],
      },
      { action: 'create', stepNo: 2, dueAt: D },
    ],
    [
      'a single sent step completes',
      { previous: { stepNo: 1, status: 'sent', dueAt: D }, steps: [{ delayDays: 0 }] },
      { action: 'complete' },
    ],
  ])('%s', (_name, input, expected) => {
    expect(planNextStep(input)).toEqual(expected);
  });

  it.each([0, -1, 1.5, NaN, Infinity])(
    'rejects invalid step number %s before waiting',
    (stepNo) => {
      expect(() =>
        planNextStep({ previous: { stepNo, status: 'pending', dueAt: D }, steps }),
      ).toThrow(RangeError);
    },
  );
});
