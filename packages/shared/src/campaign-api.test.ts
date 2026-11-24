// S6-08a: pure campaign draft contract: start time inside the send window, strict create body.
import { describe, expect, it } from 'vitest';
import { campaignCreateSchema, startsAtAllowed } from './campaign-api.ts';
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
