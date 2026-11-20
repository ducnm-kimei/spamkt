import { describe, expect, it } from 'vitest';
import { localDateTimeToUtcMs } from './booking-time.ts';
import { planRepeatWeeks, planShifts } from './shift-plan.ts';
import type { TemplateSegment } from './shift-plan.ts';

const segment: TemplateSegment = { startsLocal: '09:00', endsLocal: '12:00' };
const userId = 'p1';
const week = '2026-11-16';

describe('planShifts', () => {
  it('deduplicates dates, skips existing work dates and sorts planned shifts', () => {
    const result = planShifts({
      userId,
      segments: [segment, { startsLocal: '14:00', endsLocal: '17:00' }],
      dates: ['2026-11-18', '2026-11-17', '2026-11-17', '2026-11-16'],
      existingWorkDates: ['2026-11-17'],
    });
    expect(result.skipped).toEqual([{ workDate: '2026-11-17', reason: 'already_has_shift' }]);
    expect(result.planned.map((s) => [s.workDate, s.startsAt])).toEqual([
      ['2026-11-16', localDateTimeToUtcMs('2026-11-16', 9 * 60)],
      ['2026-11-16', localDateTimeToUtcMs('2026-11-16', 14 * 60)],
      ['2026-11-18', localDateTimeToUtcMs('2026-11-18', 9 * 60)],
      ['2026-11-18', localDateTimeToUtcMs('2026-11-18', 14 * 60)],
    ]);
  });

  it.each([
    ['empty segments', []],
    ['invalid start time', [{ startsLocal: '9am', endsLocal: '12:00' }]],
    ['end not after start', [{ startsLocal: '12:00', endsLocal: '12:00' }]],
    ['start minute not divisible by five', [{ startsLocal: '09:01', endsLocal: '12:00' }]],
    ['overlapping segments', [segment, { startsLocal: '11:00', endsLocal: '13:00' }]],
  ])('rejects %s', (_name, segments) => {
    expect(() => planShifts({ userId, segments, dates: [week], existingWorkDates: [] })).toThrow(
      RangeError,
    );
  });

  it('allows touching segments and applies the requested timezone', () => {
    const result = planShifts({
      userId,
      segments: [segment, { startsLocal: '12:00', endsLocal: '13:00' }],
      dates: [week],
      existingWorkDates: [],
      timeZone: 'UTC',
    });
    expect(result.planned[1]!.startsAt - result.planned[0]!.startsAt).toBe(3 * 60 * 60_000);
    expect(result.planned[0]!.startsAt).toBe(Date.UTC(2026, 10, 16, 9));
  });
});

describe('planRepeatWeeks', () => {
  const repeat = (
    repeatWeeks: number,
    extra: Partial<Parameters<typeof planRepeatWeeks>[0]> = {},
  ) =>
    planRepeatWeeks({
      userId,
      sourceWeekStart: week,
      sourceShifts: [{ workDate: week, segments: [segment] }],
      repeatWeeks,
      existingWorkDates: [],
      ...extra,
    });

  it('plans one week and all twelve repeated weeks', () => {
    expect(repeat(1).planned.map((s) => s.workDate)).toEqual(['2026-11-23']);
    expect(repeat(12).planned.map((s) => s.workDate)).toEqual([
      '2026-11-23',
      '2026-11-30',
      '2026-12-07',
      '2026-12-14',
      '2026-12-21',
      '2026-12-28',
      '2027-01-04',
      '2027-01-11',
      '2027-01-18',
      '2027-01-25',
      '2027-02-01',
      '2027-02-08',
    ]);
  });

  it.each([0, 13, 1.5])('rejects repeatWeeks %s', (repeatWeeks) => {
    expect(() => repeat(repeatWeeks)).toThrow(RangeError);
  });

  it('requires a Monday source and source dates within that week', () => {
    expect(() => repeat(1, { sourceWeekStart: '2026-11-17' })).toThrow(RangeError);
    expect(() =>
      repeat(1, { sourceShifts: [{ workDate: '2026-11-23', segments: [segment] }] }),
    ).toThrow(RangeError);
  });

  it('crosses the year boundary and reports an existing destination date', () => {
    const result = planRepeatWeeks({
      userId,
      sourceWeekStart: '2026-12-28',
      sourceShifts: [{ workDate: '2026-12-29', segments: [segment] }],
      repeatWeeks: 1,
      existingWorkDates: ['2027-01-05'],
    });
    expect(result).toEqual({
      planned: [],
      skipped: [{ workDate: '2027-01-05', reason: 'already_has_shift' }],
    });
  });
});

describe('Vietnam local date conversion', () => {
  it.each(
    Array.from({ length: 12 }, (_, month) => `2026-${String(month + 1).padStart(2, '0')}-01`),
  )('%s maps local midnight using the zone rules', (date) => {
    const previousUtcMidnight = Date.UTC(2026, Number(date.slice(5, 7)) - 1, 1) - 86_400_000;
    expect(localDateTimeToUtcMs(date, 0)).toBe(previousUtcMidnight + 17 * 60 * 60_000);
  });
});
