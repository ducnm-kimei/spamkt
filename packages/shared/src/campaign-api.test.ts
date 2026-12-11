// S6-08a: pure campaign draft contract: start time inside the send window, strict create body.
import { describe, expect, it } from 'vitest';
import {
  CAMPAIGN_LIMITS,
  campaignAccountIdsOf,
  campaignContinuousCreateEnvelopeSchema,
  campaignCreateSchema,
  startsAtAllowed,
} from './campaign-api.ts';
import { CAMPAIGN_SETTINGS_DEFAULTS } from './campaign-settings.ts';

const at = (iso: string) => Date.parse(iso);
const NOW = at('2030-01-01T00:00:00Z');
const body = {
  name: 'Ưu đãi tháng 1',
  branchId: '0190a000-0000-7000-8000-00000000000a',
  channelAccountId: '0190a000-0000-7000-8000-00000000000b',
  segmentId: '0190a000-0000-7000-8000-00000000000c',
  template: 'Chào {ten_khach}',
  startsAt: '2030-01-02T02:00:00Z',
};

describe('startsAtAllowed', () => {
  const d = CAMPAIGN_SETTINGS_DEFAULTS;
  it('uses the local (UTC+7) default window 08:00-20:00', () => {
    expect(startsAtAllowed(at('2030-01-02T00:59:00Z'), NOW, d)).toBe(false);
    expect(startsAtAllowed(at('2030-01-02T01:00:00Z'), NOW, d)).toBe(true);
    expect(startsAtAllowed(at('2030-01-02T12:59:00Z'), NOW, d)).toBe(true);
    expect(startsAtAllowed(at('2030-01-02T13:00:00Z'), NOW, d)).toBe(false);
  });
  it('needs a start strictly in the future', () => {
    const t = at('2030-01-02T03:00:00Z');
    expect(startsAtAllowed(t, t, d)).toBe(false);
    expect(startsAtAllowed(t, t + 1, d)).toBe(false);
  });
  it('follows a tighter tenant window', () => {
    const s = { sendWindowStart: '09:00', sendWindowEnd: '17:00' };
    expect(startsAtAllowed(at('2030-01-02T01:30:00Z'), NOW, s)).toBe(false);
    expect(startsAtAllowed(at('2030-01-02T02:30:00Z'), NOW, s)).toBe(true);
  });
});

describe('campaignCreateSchema', () => {
  it('accepts a draft body, null start and an offset start', () => {
    expect(campaignCreateSchema.safeParse(body).success).toBe(true);
    expect(campaignCreateSchema.safeParse({ ...body, startsAt: null }).success).toBe(true);
    expect(
      campaignCreateSchema.safeParse({ ...body, startsAt: '2030-01-02T09:00:00+07:00' }).success,
    ).toBe(true);
  });
  it('trims the name and rejects blank or too long names', () => {
    const r = campaignCreateSchema.safeParse({ ...body, name: '  Tên  ' });
    expect(r.success && r.data.name).toBe('Tên');
    expect(campaignCreateSchema.safeParse({ ...body, name: '   ' }).success).toBe(false);
    expect(campaignCreateSchema.safeParse({ ...body, name: 'a'.repeat(121) }).success).toBe(false);
    expect(campaignCreateSchema.safeParse({ ...body, name: 'a\u0000' }).success).toBe(false);
  });
  it('rejects an extra key and a start without offset', () => {
    expect(campaignCreateSchema.safeParse({ ...body, phone: '0901234567' }).success).toBe(false);
    expect(
      campaignCreateSchema.safeParse({ ...body, startsAt: '2030-01-02T09:00:00' }).success,
    ).toBe(false);
    expect(campaignCreateSchema.safeParse({ ...body, startsAt: undefined }).success).toBe(false);
  });
});

// S15-08b (ADR 0003 M11): a campaign sends through a set of 1-20 Zalo accounts; the first is primary.
describe('campaign account set', () => {
  const A = '0190a000-0000-7000-8000-0000000000aa';
  const B = '0190a000-0000-7000-8000-0000000000bb';
  const noAccount = {
    name: body.name,
    branchId: body.branchId,
    segmentId: body.segmentId,
    template: body.template,
    startsAt: body.startsAt,
  };
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => `0190a000-0000-7000-8000-${String(i).padStart(12, '0')}`);
  const schemas = [
    ['broadcast', campaignCreateSchema, noAccount],
    [
      'continuous envelope',
      campaignContinuousCreateEnvelopeSchema,
      { name: body.name, branchId: body.branchId, kind: 'event' },
    ],
  ] as const;

  it('caps the set at 20 accounts', () => {
    expect(CAMPAIGN_LIMITS.channelAccountsPerCampaign).toBe(20);
  });
  it.each(schemas)('%s: accepts the old single account body', (_n, schema, base) => {
    const r = schema.safeParse({ ...base, channelAccountId: A });
    expect(r.success).toBe(true);
    expect(r.success && campaignAccountIdsOf(r.data)).toEqual([A]);
  });
  it.each(schemas)('%s: accepts an ordered set, the first is the primary', (_n, schema, base) => {
    const r = schema.safeParse({ ...base, channelAccountIds: [B, A] });
    expect(r.success).toBe(true);
    expect(r.success && campaignAccountIdsOf(r.data)).toEqual([B, A]);
    expect(schema.safeParse({ ...base, channelAccountIds: many(20) }).success).toBe(true);
  });
  it.each(schemas)(
    '%s: rejects both, neither, empty, too many and duplicates',
    (_n, schema, base) => {
      expect(
        schema.safeParse({ ...base, channelAccountId: A, channelAccountIds: [A] }).success,
      ).toBe(false);
      expect(schema.safeParse(base).success).toBe(false);
      expect(schema.safeParse({ ...base, channelAccountIds: [] }).success).toBe(false);
      expect(schema.safeParse({ ...base, channelAccountIds: many(21) }).success).toBe(false);
      expect(schema.safeParse({ ...base, channelAccountIds: [A, A.toUpperCase()] }).success).toBe(
        false,
      );
      expect(schema.safeParse({ ...base, channelAccountIds: [A, 'nope'] }).success).toBe(false);
    },
  );
  it('lower-cases the ids and keeps their order', () => {
    expect(campaignAccountIdsOf({ channelAccountIds: [B.toUpperCase(), A] })).toEqual([B, A]);
    expect(campaignAccountIdsOf({ channelAccountId: A.toUpperCase() })).toEqual([A]);
  });
});
