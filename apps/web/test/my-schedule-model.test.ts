import { describe, expect, it } from 'vitest';
import { buildScheduleRows, scheduleWindow } from '../lib/my-day/schedule';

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
