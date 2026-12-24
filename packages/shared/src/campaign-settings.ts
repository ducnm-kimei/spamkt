// S6-05b; Q-55 (a): tenant campaign settings may only tighten the platform bounds. Pure, no throw.
import { z } from 'zod';
import { parseHm } from './booking-time.ts';

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const MIN_START = 8 * 60;
const MAX_START = 20 * 60;
const MAX_END = 21 * 60; // Owner 16/12/2026: end ceiling raised; the default stays 20:00.

const hm = z.string().regex(HM);
// zod v4 runs refine even after regex fails: never call parseHm on an unchecked string.
const mins = (v: string): number => (HM.test(v) ? parseHm(v) : Number.NaN);
const startField = hm.refine((v) => mins(v) >= MIN_START && mins(v) < MAX_START);
const endField = hm.refine((v) => mins(v) > MIN_START && mins(v) <= MAX_END);
const maxField = z.number().int().min(1).max(2);
const pctField = z.number().int().min(5).max(10);

const pairOk = (s?: string, e?: string): boolean =>
  s === undefined || e === undefined || mins(s) < mins(e);

export const campaignSettingsSchema = z
  .strictObject({
    sendWindowStart: startField.optional(),
    sendWindowEnd: endField.optional(),
    maxPerCustomer7d: maxField.optional(),
    autoPauseErrorPct: pctField.optional(),
    approvalRequired: z.boolean().optional(),
  })
  .refine((v) => pairOk(v.sendWindowStart, v.sendWindowEnd), {
    message: 'sendWindowStart must be before sendWindowEnd',
    path: ['sendWindowEnd'],
  });

export interface CampaignRules {
  sendWindowStart: string;
  sendWindowEnd: string;
  maxPerCustomer7d: number;
  autoPauseErrorPct: number;
}
export interface CampaignSettings extends CampaignRules {
  approvalRequired: boolean;
}

export const CAMPAIGN_SETTINGS_DEFAULTS: CampaignSettings = {
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 10,
  approvalRequired: true,
};

/** Always returns all 5 keys: a wrong or missing key falls back to its default. */
export function effectiveCampaignSettings(raw: unknown): CampaignSettings {
  const d = CAMPAIGN_SETTINGS_DEFAULTS;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ...d };
  const r = raw as Record<string, unknown>;
  const pick = <T>(schema: z.ZodType<T>, key: string, fallback: T): T => {
    const p = schema.safeParse(r[key]);
    return p.success ? p.data : fallback;
  };
  let start = pick(startField, 'sendWindowStart', d.sendWindowStart);
  let end = pick(endField, 'sendWindowEnd', d.sendWindowEnd);
  if (parseHm(start) >= parseHm(end)) {
    start = d.sendWindowStart;
    end = d.sendWindowEnd;
  }
  return {
    sendWindowStart: start,
    sendWindowEnd: end,
    maxPerCustomer7d: pick(maxField, 'maxPerCustomer7d', d.maxPerCustomer7d),
    autoPauseErrorPct: pick(pctField, 'autoPauseErrorPct', d.autoPauseErrorPct),
    approvalRequired: pick(z.boolean(), 'approvalRequired', d.approvalRequired),
  };
}

// S6-03c: plan feature flag that unlocks the campaign module for a tenant.
export const PLAN_FEATURE_CAMPAIGN = 'campaign';

export function planHasCampaign(features: readonly string[]): boolean {
  return features.includes(PLAN_FEATURE_CAMPAIGN);
}
