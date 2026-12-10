import { localDateTimeToUtcMs } from './booking-time.ts';
import { buildOwnScheduleDays } from './own-schedule.ts';
import { describe, expect, it } from 'vitest';

const date = (day: string, hour: number, minute = 0) =>
  localDateTimeToUtcMs(day, hour * 60 + minute);
const segment = (day: string, start: number, end: number) => ({
  branchId: 'A',
  startMs: date(day, start),
  endMs: date(day, end),
});

describe('buildOwnScheduleDays', () => {
  it('builds weekly weekdays and omits empty weekend days', () => {
    const days = buildOwnScheduleDays({
      dates: [
        '2026-12-07',
        '2026-12-08',
        '2026-12-09',
        '2026-12-10',
        '2026-12-11',
        '2026-12-12',
        '2026-12-13',
      ],
      shifts: [],
      weekly: [
        ...[1, 2, 3, 4, 5].map((weekday) => ({
          branchId: 'A',
          weekday,
          startsLocal: '08:00',
          endsLocal: '17:00',
        })),
      ],
    });

    expect(days).toHaveLength(5);
    expect(days.every((day) => day.source === 'weekly')).toBe(true);
    expect(days.map((day) => day.date)).toEqual([
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
    ]);
  });

  it('uses an exception for the whole date instead of weekly rows', () => {
    const days = buildOwnScheduleDays({
      dates: ['2026-12-07'],
      shifts: [segment('2026-12-07', 8, 12)],
      weekly: [{ branchId: 'A', weekday: 1, startsLocal: '08:00', endsLocal: '17:00' }],
    });

    expect(days).toEqual([
      {
        date: '2026-12-07',
        branchId: 'A',
        source: 'exception',
        segments: [{ startMs: date('2026-12-07', 8), endMs: date('2026-12-07', 12) }],
      },
    ]);
  });

  it('keeps separate weekly segments sorted', () => {
    const days = buildOwnScheduleDays({
      dates: ['2026-12-07'],
      shifts: [],
      weekly: [
        { branchId: 'A', weekday: 1, startsLocal: '13:00', endsLocal: '17:00' },
        { branchId: 'A', weekday: 1, startsLocal: '08:00', endsLocal: '12:00' },
      ],
    });

    expect(days[0]?.segments).toEqual([
      { startMs: date('2026-12-07', 8), endMs: date('2026-12-07', 12) },
      { startMs: date('2026-12-07', 13), endMs: date('2026-12-07', 17) },
    ]);
  });

  it('suppresses weekly rows across branches when any exception exists that day', () => {
    const days = buildOwnScheduleDays({
      dates: ['2026-12-07'],
      shifts: [{ branchId: 'B', startMs: date('2026-12-07', 10), endMs: date('2026-12-07', 11) }],
      weekly: [{ branchId: 'A', weekday: 1, startsLocal: '08:00', endsLocal: '17:00' }],
    });

    expect(days).toEqual([
      {
        date: '2026-12-07',
        branchId: 'B',
        source: 'exception',
        segments: [{ startMs: date('2026-12-07', 10), endMs: date('2026-12-07', 11) }],
      },
    ]);
  });

  it('assigns a late UTC shift to its local date', () => {
    const days = buildOwnScheduleDays({
      dates: ['2026-12-07'],
      shifts: [
        {
          branchId: 'A',
          startMs: Date.parse('2026-12-07T16:30:00Z'),
          endMs: Date.parse('2026-12-07T17:30:00Z'),
        },
      ],
      weekly: [],
    });

    expect(days[0]?.date).toBe('2026-12-07');
  });

  it('drops empty intervals and merges overlaps', () => {
    expect(buildOwnScheduleDays({ dates: ['2026-12-07'], shifts: [], weekly: [] })).toEqual([]);

    const days = buildOwnScheduleDays({
      dates: ['2026-12-07'],
      shifts: [
        segment('2026-12-07', 8, 12),
        segment('2026-12-07', 11, 14),
        { branchId: 'A', startMs: date('2026-12-07', 14), endMs: date('2026-12-07', 14) },
      ],
      weekly: [],
    });

    expect(days[0]?.segments).toEqual([
      { startMs: date('2026-12-07', 8), endMs: date('2026-12-07', 14) },
    ]);
  });
});
