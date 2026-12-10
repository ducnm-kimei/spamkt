import { describe, expect, it } from 'vitest';
import { groupOpeningHours, openState, upcomingClosures, type HoursRow } from '../lib/portal/hours';

const day = (weekday: number, opensAt: string, closesAt: string): HoursRow => ({
  weekday,
  opensAt,
  closesAt,
});

const monToSat = [1, 2, 3, 4, 5, 6].map((w) => day(w, '09:00', '20:00'));

describe('groupOpeningHours', () => {
  it.each<[string, HoursRow[], { from: number; to: number; ranges: string[] }[]]>([
    [
      'Mon–Sat and a shorter Sunday',
      [...monToSat, day(7, '09:00', '18:00')],
      [
        { from: 1, to: 6, ranges: ['9:00–20:00'] },
        { from: 7, to: 7, ranges: ['9:00–18:00'] },
      ],
    ],
    [
      'a Wednesday off mid-week',
      monToSat.filter((row) => row.weekday !== 3).concat(day(7, '09:00', '20:00')),
      [
        { from: 1, to: 2, ranges: ['9:00–20:00'] },
        { from: 3, to: 3, ranges: [] },
        { from: 4, to: 7, ranges: ['9:00–20:00'] },
      ],
    ],
    [
      'two ranges a day, given out of order',
      [1, 2, 3, 4, 5, 6, 7].flatMap((w) => [day(w, '13:00', '20:00'), day(w, '09:00', '12:00')]),
      [{ from: 1, to: 7, ranges: ['9:00–12:00', '13:00–20:00'] }],
    ],
    ['no rows', [], [{ from: 1, to: 7, ranges: [] }]],
  ])('%s', (_name, rows, expected) => {
    expect(groupOpeningHours(rows)).toEqual(expected);
  });

  it('keeps a leading zero in minutes and a two-digit hour', () => {
    expect(groupOpeningHours([day(1, '10:30', '21:05')])[0]).toEqual({
      from: 1,
      to: 1,
      ranges: ['10:30–21:05'],
    });
  });
});

describe('openState', () => {
  // Monday 07/12/2026 in Vietnam (UTC+7).
  const rows = [...monToSat, day(7, '09:00', '18:00')];
  const vn = (hm: string) => Date.parse(`2026-12-07T${hm}:00+07:00`);

  it.each([
    ['08:59', false],
    ['09:00', true],
    ['19:59', true],
    ['20:00', false],
  ])('Monday %s VN → open %s', (hm, open) => {
    expect(openState(rows, vn(hm))).toEqual({ weekday: 1, open });
  });

  it('uses the Vietnam date, not the UTC one', () => {
    // Sunday 17:30 UTC is 00:30 Monday 07/12 in Vietnam.
    expect(openState(rows, Date.parse('2026-12-06T17:30:00Z'))).toEqual({
      weekday: 1,
      open: false,
    });
  });

  it('is closed on a day without rows', () => {
    expect(openState(monToSat, Date.parse('2026-12-13T10:00:00+07:00'))).toEqual({
      weekday: 7,
      open: false,
    });
  });

  it('is closed inside hours when today (Vietnam date) is a closure date', () => {
    expect(openState(rows, vn('10:00'), [{ date: '2026-12-07' }])).toEqual({
      weekday: 1,
      open: false,
    });
  });

  it('ignores a closure on another date', () => {
    expect(openState(rows, vn('10:00'), [{ date: '2026-12-08' }, { date: '2026-12-06' }])).toEqual({
      weekday: 1,
      open: true,
    });
  });

  it('matches the closure by the Vietnam date, not the UTC one', () => {
    // 02:30 UTC on 07/12 is 09:30 on 07/12 in Vietnam; 17:30 UTC on 07/12 is 00:30 on 08/12.
    const lateRows = [day(1, '09:00', '20:00'), day(2, '00:00', '23:59')];
    expect(
      openState(lateRows, Date.parse('2026-12-07T02:30:00Z'), [{ date: '2026-12-07' }]),
    ).toEqual({ weekday: 1, open: false });
    expect(
      openState(lateRows, Date.parse('2026-12-07T17:30:00Z'), [{ date: '2026-12-07' }]),
    ).toEqual({ weekday: 2, open: true });
    expect(
      openState(lateRows, Date.parse('2026-12-07T17:30:00Z'), [{ date: '2026-12-08' }]),
    ).toEqual({ weekday: 2, open: false });
  });
});

describe('upcomingClosures', () => {
  // 10:00 on 07/12/2026 in Vietnam; 03:00 UTC the same day.
  const now = Date.parse('2026-12-07T10:00:00+07:00');

  it('keeps today up to 29 days ahead, sorted ascending', () => {
    const closures = [
      { date: '2027-01-06' }, // +30: dropped
      { date: '2027-01-05' }, // +29: kept
      { date: '2026-12-06' }, // yesterday: dropped
      { date: '2026-12-24' },
      { date: '2026-12-07' }, // today: kept
    ];
    expect(upcomingClosures(closures, now)).toEqual([
      { date: '2026-12-07' },
      { date: '2026-12-24' },
      { date: '2027-01-05' },
    ]);
  });

  it('counts days from the Vietnam date', () => {
    // 18:00 UTC on 06/12 is 01:00 on 07/12 in Vietnam: 06/12 is already yesterday.
    const lateUtc = Date.parse('2026-12-06T18:00:00Z');
    expect(upcomingClosures([{ date: '2026-12-06' }, { date: '2026-12-07' }], lateUtc)).toEqual([
      { date: '2026-12-07' },
    ]);
  });
});
