import { describe, expect, it } from 'vitest';
import * as requests from './shift-requests.ts';

const { timeOffCreateSchema, timeOffRangeMs } = requests;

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

describe('time-off decision contracts', () => {
  it('uses the cancellation version contract for approval', () => {
    expect(requests.timeOffApproveSchema).toBe(requests.timeOffCancelSchema);
  });

  it('trims rejection reasons and accepts 200 Unicode code points', () => {
    const reason = '🌿'.repeat(200);
    expect(requests.timeOffRejectSchema.safeParse({ version: 1, reason: ` ${reason} ` })).toEqual({
      success: true,
      data: { version: 1, reason },
    });
  });

  it.each([
    { version: 1 },
    { version: 1, reason: ' ' },
    { version: 1, reason: 'x'.repeat(201) },
    { version: 1, reason: '\u0000' },
    { version: 1, reason: '\ud800' },
    { version: 0, reason: 'Valid reason' },
  ])('rejects invalid rejection input %j', (body) => {
    expect(requests.timeOffRejectSchema.safeParse(body).success).toBe(false);
  });
});

describe('shift swap request contracts', () => {
  it('exposes a stable error code for an already pending source day', () => {
    expect(requests.SHIFT_REQUEST_ERROR_CODES).toHaveProperty(
      'SWAP_ALREADY_PENDING',
      'SWAP_ALREADY_PENDING',
    );
  });

  it('exposes a stable error code for dates that elapsed before approval', () => {
    expect(requests.SHIFT_REQUEST_ERROR_CODES).toHaveProperty(
      'SWAP_DATE_IN_PAST',
      'SWAP_DATE_IN_PAST',
    );
  });

  it('accepts a strict self-service swap request', () => {
    expect(
      requests.shiftSwapCreateSchema.safeParse({
        sourceWorkDate: '2026-12-01',
        targetWorkDate: '2026-12-02',
        targetTemplateId: '01900000-0000-7000-8000-000000000001',
        reason: 'Appointment conflict',
      }).success,
    ).toBe(true);
  });

  it.each([
    { sourceWorkDate: '2026-12-01', targetWorkDate: '2026-12-02', targetTemplateId: 'bad' },
    {
      sourceWorkDate: '2026-12-01',
      targetWorkDate: '2026-12-02',
      targetTemplateId: '01900000-0000-7000-8000-000000000001',
      userId: '01900000-0000-7000-8000-000000000002',
    },
    {
      sourceWorkDate: '2026-12-01',
      targetWorkDate: '2026-12-02',
      targetTemplateId: '01900000-0000-7000-8000-000000000001',
      reason: 'x'.repeat(501),
    },
  ])('rejects malformed or target-user input %j', (body) => {
    expect(requests.shiftSwapCreateSchema.safeParse(body).success).toBe(false);
  });

  it('reuses phase-b decision request contracts', () => {
    expect(requests.shiftSwapCancelSchema).toBe(requests.timeOffCancelSchema);
    expect(requests.shiftSwapApproveSchema).toBe(requests.timeOffApproveSchema);
    expect(requests.shiftSwapRejectSchema).toBe(requests.timeOffRejectSchema);
  });
});
