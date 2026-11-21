import { describe, expect, it } from 'vitest';
import { timeOffCreateSchema, timeOffRangeMs } from './shift-requests.ts';

describe('time-off request contracts', () => {
  it.each([
    ['one local day', '2026-12-01', '2026-12-01', 1],
    ['two consecutive local days', '2026-12-01', '2026-12-02', 2],
    ['62 local days', '2026-12-01', '2027-01-31', 62],
  ] as const)('converts %s into a half-open range', (_label, fromDate, toDate, days) => {
    const [from, to] = timeOffRangeMs({ allDay: true, fromDate, toDate });
    expect(to - from).toBe(days * 86_400_000);
  });

  it('rejects a 63-day range', () => {
    expect(() =>
      timeOffRangeMs({ allDay: true, fromDate: '2026-12-01', toDate: '2027-02-01' }),
    ).toThrow();
  });

  it.each([
    [
      {
        allDay: true,
        fromDate: '2026-12-01',
        toDate: '2026-12-01',
        startsAt: '2026-12-01T00:00:00Z',
      },
    ],
    [
      {
        allDay: false,
        startsAt: '2026-12-01T10:00:00+07:00',
        endsAt: '2026-12-01T11:00:00+07:00',
        fromDate: '2026-12-01',
        toDate: '2026-12-01',
      },
    ],
    [{ allDay: false, startsAt: '2026-12-01T10:00:00', endsAt: '2026-12-01T11:00:00Z' }],
    [{ allDay: true, fromDate: '2026-12-01', toDate: '2026-12-01', reason: 'x'.repeat(501) }],
    [{ allDay: true, fromDate: '2026-12-01', toDate: '2026-12-01', reason: '\u0000' }],
    [{ allDay: true, fromDate: '2026-12-01', toDate: '2026-12-01', userId: 'bad' }],
  ])('rejects malformed input %j', (body) => {
    expect(timeOffCreateSchema.safeParse(body).success).toBe(false);
  });

  it('accepts the 500-character boundary after trimming', () => {
    expect(
      timeOffCreateSchema.safeParse({
        allDay: true,
        fromDate: '2026-12-01',
        toDate: '2026-12-01',
        reason: ` ${'x'.repeat(500)} `,
      }).success,
    ).toBe(true);
  });

  it('treats an empty reason as absent', () => {
    const parsed = timeOffCreateSchema.safeParse({
      allDay: true,
      fromDate: '2026-12-01',
      toDate: '2026-12-01',
      reason: '',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.reason).toBeUndefined();
  });
});
