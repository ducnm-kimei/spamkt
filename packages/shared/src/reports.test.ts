// S3-16e; US-INB-15; brainstorm §3.8; invariants 2, 7: strict report contracts.
import { describe, expect, it } from 'vitest';
import { responseTimeReportQuerySchema, responseTimeReportSchema } from './reports.ts';

describe('response report contracts', () => {
  it.each([{ foo: '1' }, { from: '12/11/2026' }, { to: '2026-02-30' }, { from: '0000-01-01' }])(
    'rejects malformed query %j',
    (query) => expect(responseTimeReportQuerySchema.safeParse(query).success).toBe(false),
  );
  it('accepts dates and defaults at the service boundary', () => {
    expect(responseTimeReportQuerySchema.parse({})).toEqual({});
    expect(responseTimeReportQuerySchema.parse({ from: '2026-11-01' })).toEqual({
      from: '2026-11-01',
    });
  });
  it('rejects unknown response keys at every level', () => {
    const metrics = {
      conversations: 0,
      answered: 0,
      answeredWithinSla: 0,
      overdueOpen: 0,
      withinSlaRate: null,
      medianSeconds: null,
      p90Seconds: null,
    };
    const report = {
      from: '2026-11-01',
      to: '2026-11-07',
      timeZone: 'Asia/Ho_Chi_Minh',
      slaMinutes: null,
      totals: metrics,
      byChannelAccount: [],
      byResponder: [],
    };
    expect(responseTimeReportSchema.safeParse(report).success).toBe(true);
    for (const invalid of [
      { ...report, extra: 1 },
      { ...report, totals: { ...metrics, extra: 1 } },
      {
        ...report,
        byChannelAccount: [
          {
            ...metrics,
            channelAccountId: '019a7641-2222-7000-8000-000000000001',
            channelAccountName: 'A',
            extra: 1,
          },
        ],
      },
      {
        ...report,
        byResponder: [{ ...metrics, origin: 'other_device', userId: null, name: null, extra: 1 }],
      },
    ]) {
      expect(responseTimeReportSchema.safeParse(invalid).success).toBe(false);
    }
  });
  it('accepts a channel account row and rejects the old byBranch key', () => {
    const metrics = {
      conversations: 0,
      answered: 0,
      answeredWithinSla: 0,
      overdueOpen: 0,
      withinSlaRate: null,
      medianSeconds: null,
      p90Seconds: null,
    };
    const report = {
      from: '2026-11-01',
      to: '2026-11-07',
      timeZone: 'Asia/Ho_Chi_Minh',
      slaMinutes: null,
      totals: metrics,
      byChannelAccount: [
        {
          ...metrics,
          channelAccountId: '019a7641-2222-7000-8000-000000000001',
          channelAccountName: null,
        },
      ],
      byResponder: [],
    };
    expect(responseTimeReportSchema.safeParse(report).success).toBe(true);
    const oldShape: Record<string, unknown> = { ...report, byBranch: [] };
    delete oldShape.byChannelAccount;
    expect(responseTimeReportSchema.safeParse(oldShape).success).toBe(false);
    expect(responseTimeReportSchema.safeParse({ ...report, byBranch: [] }).success).toBe(false);
  });
});
