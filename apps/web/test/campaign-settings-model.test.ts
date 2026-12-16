// S6-14b: the form's option lists must stay inside campaignSettingsSchema (@spamkt/shared).
import { campaignSettingsSchema } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import {
  buildPatch,
  campaignSettingsErrorKey,
  END_OPTIONS,
  endOptionsAfter,
  ERROR_PCT_OPTIONS,
  PER_CUSTOMER_OPTIONS,
  START_OPTIONS,
  withCurrent,
} from '../lib/campaign/settings';

const ok = (v: unknown) => campaignSettingsSchema.safeParse(v).success;
const err = (status: number, code: string) =>
  new ApiError(status, null, 'r', code as ConstructorParameters<typeof ApiError>[3]);
const base = {
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 10,
};

describe('options', () => {
  it('every start option is valid and nothing outside is', () => {
    expect(START_OPTIONS).toHaveLength(24);
    for (const v of START_OPTIONS)
      expect(ok({ sendWindowStart: v, sendWindowEnd: '20:00' })).toBe(true);
    for (const v of ['07:30', '20:00']) {
      expect(START_OPTIONS).not.toContain(v);
      expect(ok({ sendWindowStart: v })).toBe(false);
    }
  });
  it('every end option is valid and nothing outside is', () => {
    expect(END_OPTIONS).toHaveLength(26);
    for (const v of END_OPTIONS)
      expect(ok({ sendWindowStart: '08:00', sendWindowEnd: v })).toBe(true);
    for (const v of ['08:00', '21:30']) {
      expect(END_OPTIONS).not.toContain(v);
      expect(ok({ sendWindowEnd: v })).toBe(false);
    }
  });
  it('per-customer and error-percent lists match the schema', () => {
    expect(PER_CUSTOMER_OPTIONS).toEqual([1, 2]);
    expect(ERROR_PCT_OPTIONS).toEqual([5, 6, 7, 8, 9, 10]);
    for (const v of PER_CUSTOMER_OPTIONS) expect(ok({ maxPerCustomer7d: v })).toBe(true);
    for (const v of ERROR_PCT_OPTIONS) expect(ok({ autoPauseErrorPct: v })).toBe(true);
    for (const v of [0, 3]) expect(ok({ maxPerCustomer7d: v })).toBe(false);
    for (const v of [4, 11]) expect(ok({ autoPauseErrorPct: v })).toBe(false);
  });
});

describe('helpers', () => {
  it('withCurrent adds an off-grid value in order and leaves on-grid lists alone', () => {
    const list = withCurrent(START_OPTIONS, '08:15');
    expect(list.indexOf('08:15')).toBe(1);
    expect(list.slice(0, 3)).toEqual(['08:00', '08:15', '08:30']);
    expect(withCurrent(START_OPTIONS, '09:00')).toEqual(START_OPTIONS);
  });
  it('endOptionsAfter keeps only later times', () => {
    expect(endOptionsAfter('19:30', '20:00')).toEqual(['20:00', '20:30', '21:00']);
    const list = endOptionsAfter('08:00', '08:00');
    expect(list).not.toContain('08:00');
    expect(list).toContain('08:30');
  });
  it('buildPatch carries changed keys only, never approvalRequired', () => {
    expect(buildPatch(base, { ...base })).toEqual({});
    expect(buildPatch(base, { ...base, autoPauseErrorPct: 7 })).toEqual({ autoPauseErrorPct: 7 });
  });
  it('campaignSettingsErrorKey maps codes', () => {
    expect(campaignSettingsErrorKey(err(403, 'CAMPAIGN_DISABLED'))).toBe('disabled');
    expect(campaignSettingsErrorKey(err(422, 'CAMPAIGN_SETTINGS_INVALID'))).toBe('invalid');
    expect(campaignSettingsErrorKey(err(403, 'PERMISSION_DENIED'))).toBe('forbidden');
    expect(campaignSettingsErrorKey(new Error('x'))).toBe('generic');
  });
});
