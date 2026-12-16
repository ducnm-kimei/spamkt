import { describe, expect, it } from 'vitest';
import {
  addDays,
  buildScheduleRows,
  formatRunRange,
  groupEmptyRuns,
  scheduleWindow,
  shiftWeek,
  weekStart,
  windowWeeks,
} from '../lib/my-day/schedule';

const B = '00000000-0000-7000-8000-000000000002';
const day = (date: string, segments: [string, string][]) => ({
  date,
  branchId: B,
  source: 'weekly' as const,
  segments: segments.map(([startsAt, endsAt]) => ({ startsAt, endsAt })),
});
const leave = (
  status: 'pending' | 'approved' | 'rejected',
  startsAt: string,
  endsAt: string,
  id = 'x',
) => ({ id, branchId: B, startsAt, endsAt, allDay: true, status, version: 1 });

// 2026-11-16 is a Monday.
const FROM = '2026-11-16';

describe('scheduleWindow', () => {
  it('covers 14 days from today', () => {
    expect(scheduleWindow('2026-11-30')).toEqual({ from: '2026-11-30', to: '2026-12-13' });
  });
});

describe('buildScheduleRows', () => {
  it('returns 14 consecutive empty rows for empty input', () => {
    const rows = buildScheduleRows({ from: FROM, days: [], timeOff: [] });
    expect(rows).toHaveLength(14);
    expect(rows[0]?.date).toBe('2026-11-16');
    expect(rows[13]?.date).toBe('2026-11-29');
    expect(rows.every((r) => r.ranges.length === 0 && r.leave === null)).toBe(true);
  });

  it('lists segments of a day sorted, in local time', () => {
    const rows = buildScheduleRows({
      from: FROM,
      days: [
        day(FROM, [
          ['2026-11-16T06:00:00Z', '2026-11-16T10:00:00Z'],
          ['2026-11-16T01:00:00Z', '2026-11-16T05:00:00Z'],
        ]),
      ],
      timeOff: [],
    });
    expect(rows[0]?.ranges).toEqual(['08:00–12:00', '13:00–17:00']);
    expect(rows[5]?.ranges).toEqual([]);
  });

  it('puts a 23:30 local segment on its local date', () => {
    const rows = buildScheduleRows({
      from: FROM,
      days: [day('2026-11-16', [['2026-11-16T16:30:00Z', '2026-11-16T17:30:00Z']])],
      timeOff: [],
    });
    expect(rows[0]?.ranges).toEqual(['23:30–00:30']);
    expect(rows[1]?.ranges).toEqual([]);
  });

  it('marks only the covered local day with approved leave', () => {
    const rows = buildScheduleRows({
      from: FROM,
      days: [],
      timeOff: [leave('approved', '2026-11-17T00:00:00+07:00', '2026-11-18T00:00:00+07:00')],
    });
    expect(rows[0]?.leave).toBeNull();
    expect(rows[1]?.leave).toBe('approved');
    expect(rows[2]?.leave).toBeNull();
  });

  it('prefers approved over pending on the same day', () => {
    const rows = buildScheduleRows({
      from: FROM,
      days: [],
      timeOff: [
        leave('pending', '2026-11-17T00:00:00+07:00', '2026-11-18T00:00:00+07:00', 'a'),
        leave('approved', '2026-11-17T00:00:00+07:00', '2026-11-18T00:00:00+07:00', 'b'),
      ],
    });
    expect(rows[1]?.leave).toBe('approved');
  });

  it('shows pending and ignores rejected', () => {
    const rows = buildScheduleRows({
      from: FROM,
      days: [],
      timeOff: [
        leave('pending', '2026-11-18T00:00:00+07:00', '2026-11-19T00:00:00+07:00'),
        leave('rejected', '2026-11-19T00:00:00+07:00', '2026-11-20T00:00:00+07:00'),
      ],
    });
    expect(rows[2]?.leave).toBe('pending');
    expect(rows[3]?.leave).toBeNull();
  });
});

describe('week helpers', () => {
  it('weekStart returns the Monday', () => {
    expect(weekStart('2026-11-22')).toBe('2026-11-16');
    expect(weekStart('2026-11-16')).toBe('2026-11-16');
  });

  it('windowWeeks covers the 14-day window with 2 or 3 weeks', () => {
    const mon = windowWeeks('2026-11-16');
    expect(mon).toHaveLength(2);
    expect(mon.every((w) => w.cells.every((c) => c.inWindow))).toBe(true);
    const wed = windowWeeks('2026-12-16');
    expect(wed).toHaveLength(3);
    expect(wed[0]!.cells.map((c) => c.inWindow)).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(wed[2]!.cells.map((c) => c.inWindow)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
    const sun = windowWeeks('2026-11-22');
    expect(sun).toHaveLength(3);
    expect(sun[0]!.cells.filter((c) => c.inWindow).map((c) => c.date)).toEqual(['2026-11-22']);
  });

  it('shiftWeek stops at the edges and keeps the weekday or the nearest day', () => {
    const weeks = windowWeeks('2026-12-16');
    expect(shiftWeek(weeks, '2026-12-16', -1)).toBeNull();
    expect(shiftWeek(weeks, '2026-12-29', 1)).toBeNull();
    expect(shiftWeek(weeks, '2026-12-16', 1)).toBe('2026-12-23');
    expect(shiftWeek(weeks, '2026-12-23', 1)).toBe('2026-12-29');
  });
});

describe('groupEmptyRuns', () => {
  const rowsWith = (
    shiftDays: number[],
    extra: Partial<ReturnType<typeof buildScheduleRows>[number]>[] = [],
  ) => {
    const rows = buildScheduleRows({ from: FROM, days: [], timeOff: [] });
    shiftDays.forEach((i) => {
      rows[i] = { ...rows[i]!, ranges: ['08:00–17:00'] };
    });
    extra.forEach((patch, i) => {
      if (Object.keys(patch).length > 0) rows[i] = { ...rows[i]!, ...patch };
    });
    return rows;
  };
  const d = (n: number) => addDays(FROM, n);

  it('one run when nothing is scheduled', () => {
    expect(groupEmptyRuns(rowsWith([]))).toEqual([{ from: d(0), to: d(13) }]);
  });

  it('splits around scattered shifts', () => {
    expect(groupEmptyRuns(rowsWith([0, 5, 9]))).toEqual([
      { from: d(1), to: d(4) },
      { from: d(6), to: d(8) },
      { from: d(10), to: d(13) },
    ]);
  });

  it('ignores gaps of 1-2 days', () => {
    expect(groupEmptyRuns(rowsWith([0, 3, 6, 9, 12]))).toEqual([]);
  });

  it('approved/pending leave and busy dates split runs, rejected does not', () => {
    const approved = buildScheduleRows({
      from: FROM,
      days: [],
      timeOff: [leave('approved', `${d(5)}T00:00:00+07:00`, `${d(6)}T00:00:00+07:00`)],
    });
    expect(groupEmptyRuns(approved)).toEqual([
      { from: d(0), to: d(4) },
      { from: d(6), to: d(13) },
    ]);
    const pending = buildScheduleRows({
      from: FROM,
      days: [],
      timeOff: [leave('pending', `${d(5)}T00:00:00+07:00`, `${d(6)}T00:00:00+07:00`)],
    });
    expect(groupEmptyRuns(pending)).toHaveLength(2);
    const rejected = buildScheduleRows({
      from: FROM,
      days: [],
      timeOff: [leave('rejected', `${d(5)}T00:00:00+07:00`, `${d(6)}T00:00:00+07:00`)],
    });
    expect(groupEmptyRuns(rejected)).toHaveLength(1);
    expect(groupEmptyRuns(rowsWith([]), new Set([d(5)]))).toHaveLength(2);
  });

  it('shifts on days 0-6 leave one run for days 7-13', () => {
    expect(groupEmptyRuns(rowsWith([0, 1, 2, 3, 4, 5, 6]))).toEqual([{ from: d(7), to: d(13) }]);
  });
});

describe('formatRunRange', () => {
  it('formats within a month and across months without leading zeros', () => {
    expect(formatRunRange('2026-12-16', '2026-12-29')).toBe('16–29/12');
    expect(formatRunRange('2026-12-28', '2027-01-03')).toBe('28/12–3/1');
  });
});
