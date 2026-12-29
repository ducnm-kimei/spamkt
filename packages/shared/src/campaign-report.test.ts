import { describe, expect, it } from 'vitest';
import {
  campaignReportQuerySchema,
  campaignReportSchema,
  campaignTotalsQuerySchema,
  campaignTotalsReportSchema,
  repliedRate,
} from './campaign-report.ts';

describe('campaign report contracts (S7-11a)', () => {
  it.each([
    { from: '2026-01-01', to: '2026-01-02', extra: 'no' },
    { from: '1999-12-31', to: '2000-01-01' },
    { from: '2100-12-31', to: '9999-12-31' },
    { from: '2026-02-30', to: '2026-03-01' },
  ])('rejects invalid query %#', (query) => {
    expect(campaignReportQuerySchema.safeParse(query).success).toBe(false);
  });

  it('computes a replied rate only when messages were sent', () => {
    expect(repliedRate(0, 0)).toBeNull();
    expect(repliedRate(4, 1)).toBe(0.25);
  });

  it.each(['name', 'phone', 'customerId'])('rejects private field %s', (key) => {
    const report = {
      campaignId: '01900000-0000-7000-8000-000000000001',
      kind: 'broadcast',
      timeZone: 'Asia/Ho_Chi_Minh',
      from: null,
      to: null,
      totals: {
        expected: 0,
        sent: 0,
        waiting: 0,
        replied: 0,
        repliedRate: null,
        unknown: { total: 0, byCode: [] },
        failed: { total: 0, byCode: [] },
        skipped: { total: 0, byReason: [] },
        bookings: 0,
        bookingsCompleted: 0,
      },
      steps: [],
      [key]: 'private',
    };
    expect(campaignReportSchema.safeParse(report).success).toBe(false);
  });

  it('accepts zero totals and no steps', () => {
    expect(
      campaignReportSchema.safeParse({
        campaignId: '01900000-0000-7000-8000-000000000001',
        kind: 'broadcast',
        timeZone: 'Asia/Ho_Chi_Minh',
        from: null,
        to: null,
        totals: {
          expected: 0,
          sent: 0,
          waiting: 0,
          replied: 0,
          repliedRate: null,
          unknown: { total: 0, byCode: [] },
          failed: { total: 0, byCode: [] },
          skipped: { total: 0, byReason: [] },
          bookings: 0,
          bookingsCompleted: 0,
        },
        steps: [],
      }).success,
    ).toBe(true);
  });
});

describe('campaign totals contracts (S7-11b)', () => {
  const report = {
    from: '2026-11-24',
    to: '2026-11-30',
    timeZone: 'Asia/Ho_Chi_Minh',
    campaigns: 2,
    sent: 4,
    unknown: 1,
    replied: 1,
    repliedRate: 0.25,
    bookings: 3,
    bookingsCompleted: 1,
  };
  it('accepts aggregate counts and optional query dates', () => {
    expect(campaignTotalsReportSchema.parse(report)).toEqual(report);
    expect(campaignTotalsQuerySchema.parse({})).toEqual({});
    expect(campaignTotalsQuerySchema.parse({ from: report.from })).toEqual({ from: report.from });
    expect(repliedRate(0, 0)).toBeNull();
  });
  it.each([
    { name: 'private' },
    { phone: '+84912345999' },
    { text: 'private' },
    { campaigns: -1 },
    { sent: 1.5 },
    { unknown: -1 },
    { unknown: undefined },
    { replied: -1 },
    { bookings: -1 },
    { bookingsCompleted: 1.5 },
    { repliedRate: 1.01 },
    { repliedRate: -0.1 },
    { timeZone: 'UTC' },
    { from: null },
  ])('rejects invalid totals %j', (override) => {
    expect(campaignTotalsReportSchema.safeParse({ ...report, ...override }).success).toBe(false);
  });
  it.each([{ x: 1 }, { branchIds: 'all' }, { from: '2026-02-30' }, { to: '1999-12-31' }])(
    'rejects invalid query %j',
    (query) => {
      expect(campaignTotalsQuerySchema.safeParse(query).success).toBe(false);
    },
  );
});
