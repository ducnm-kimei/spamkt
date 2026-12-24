import { describe, expect, it } from 'vitest';
import {
  CAMPAIGN_SETTINGS_DEFAULTS,
  campaignSettingsSchema,
  effectiveCampaignSettings,
  planHasCampaign,
} from './campaign-settings.ts';

const ok = (v: unknown): boolean => campaignSettingsSchema.safeParse(v).success;

describe('campaignSettingsSchema', () => {
  it('accepts empty object and valid bounds', () => {
    expect(ok({})).toBe(true);
    expect(ok({ sendWindowStart: '08:00', sendWindowEnd: '20:00' })).toBe(true);
    expect(ok({ maxPerCustomer7d: 1, autoPauseErrorPct: 5, approvalRequired: false })).toBe(true);
  });
  it('rejects window outside 08:00-21:00 or misordered', () => {
    expect(ok({ sendWindowStart: '07:59' })).toBe(false);
    expect(ok({ sendWindowEnd: '20:00' })).toBe(true);
    expect(ok({ sendWindowEnd: '21:00' })).toBe(true);
    expect(ok({ sendWindowEnd: '21:01' })).toBe(false);
    expect(ok({ sendWindowStart: '10:00', sendWindowEnd: '10:00' })).toBe(false);
    expect(ok({ sendWindowStart: '12:00', sendWindowEnd: '09:00' })).toBe(false);
  });
  it('rejects bad format', () => {
    expect(ok({ sendWindowStart: '8:00' })).toBe(false);
    expect(ok({ sendWindowEnd: '24:00' })).toBe(false);
    expect(ok({ sendWindowEnd: '19:60' })).toBe(false);
  });
  it('bounds numbers (only tighter)', () => {
    for (const [v, r] of [
      [0, false],
      [1, true],
      [2, true],
      [3, false],
    ] as const) {
      expect(ok({ maxPerCustomer7d: v })).toBe(r);
    }
    for (const [v, r] of [
      [4, false],
      [5, true],
      [10, true],
      [11, false],
      [1.5, false],
    ] as const) {
      expect(ok({ autoPauseErrorPct: v })).toBe(r);
    }
  });
  it('rejects unknown keys', () => {
    expect(ok({ foo: 1 })).toBe(false);
  });
});

describe('effectiveCampaignSettings', () => {
  it('defaults', () => {
    expect(effectiveCampaignSettings({})).toEqual(CAMPAIGN_SETTINGS_DEFAULTS);
    expect(effectiveCampaignSettings(null)).toEqual(CAMPAIGN_SETTINGS_DEFAULTS);
    expect(CAMPAIGN_SETTINGS_DEFAULTS).toEqual({
      sendWindowStart: '08:00',
      sendWindowEnd: '20:00',
      maxPerCustomer7d: 2,
      autoPauseErrorPct: 10,
      approvalRequired: true,
    });
  });
  it('bad pair falls back to both defaults; bad key only that key', () => {
    expect(effectiveCampaignSettings({ sendWindowStart: '07:00' })).toEqual(
      CAMPAIGN_SETTINGS_DEFAULTS,
    );
    expect(
      effectiveCampaignSettings({
        sendWindowStart: '12:00',
        sendWindowEnd: '09:00',
        maxPerCustomer7d: 1,
      }),
    ).toEqual({ ...CAMPAIGN_SETTINGS_DEFAULTS, maxPerCustomer7d: 1 });
    expect(effectiveCampaignSettings({ autoPauseErrorPct: 99, approvalRequired: false })).toEqual({
      ...CAMPAIGN_SETTINGS_DEFAULTS,
      approvalRequired: false,
    });
  });
  it('keeps valid tighter values', () => {
    expect(
      effectiveCampaignSettings({
        sendWindowStart: '09:00',
        sendWindowEnd: '18:00',
        autoPauseErrorPct: 5,
      }),
    ).toEqual({
      ...CAMPAIGN_SETTINGS_DEFAULTS,
      sendWindowStart: '09:00',
      sendWindowEnd: '18:00',
      autoPauseErrorPct: 5,
    });
  });
});

describe('planHasCampaign', () => {
  it('is false for an empty feature list', () => {
    expect(planHasCampaign([])).toBe(false);
  });
  it('is false when only other features are present', () => {
    expect(planHasCampaign(['inventory'])).toBe(false);
  });
  it('is true when the campaign feature is present', () => {
    expect(planHasCampaign(['campaign'])).toBe(true);
  });
});
