import { describe, expect, it } from 'vitest';
import { campaignReportQuerySchema, campaignReportSchema, repliedRate } from './campaign-report.ts';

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
