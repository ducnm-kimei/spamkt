import { describe, expect, it } from 'vitest';
import type { Appointment } from '../lib/appointments/model';
import {
  ROSTER_ROLES,
  cellState,
  filterRoster,
  gridRows,
  mobileEntries,
  parseRosterRole,
  pickWeekDay,
  placeAppointment,
  vnMinutes,
  weekDates,
  weekMatrix,
  type Performer,
  type ShiftSegment,
  type TimeOffItem,
  type WeekPick,
} from '../lib/shifts/grid';

const D = '2026-11-16';
const at = (time: string, date = D) => `${date}T${time}:00+07:00`;
const seg = (userId: string, from: string, to: string, date = D): ShiftSegment => ({
  userId,
  workDate: date,
  startsAt: at(from, date),
  endsAt: at(to, date),
});
const off = (
  userId: string,
  status: TimeOffItem['status'],
  allDay = true,
  from = at('00:00'),
  to = at('00:00', '2026-11-17'),
): TimeOffItem => ({ userId, status, allDay, startsAt: from, endsAt: to });
const cell = (rowStartMin: number, userId = 'u1') => ({ userId, date: D, rowStartMin });
const appt = (over: Partial<Appointment> = {}): Appointment =>
  ({
    id: 'a1',
    status: 'confirmed',
    startsAt: at('09:00'),
    endsAt: at('10:30'),
    performerUserId: 'u1',
    performerName: 'An',
    serviceName: 'Peel',
    customer: { id: null, name: 'Khách' },
    ...over,
  }) as Appointment;
const roster: Performer[] = [
  { userId: 'u1', displayName: 'An', isDoctor: false, isPerformer: true },
  { userId: 'u2', displayName: 'Bình', isDoctor: true, isPerformer: true },
];

describe('filterRoster', () => {
  const input = [
    { userId: 'p1', isPerformer: true },
    { userId: 's1', isPerformer: false },
    { userId: 'p2', isPerformer: true },
  ] as const;

  it.each([
    ['tat-ca', ['p1', 's1', 'p2']],
    ['nguoi-lam', ['p1', 'p2']],
    ['nhan-vien-khac', ['s1']],
  ] as const)('keeps %s members in input order in a new array', (role, expected) => {
    const result = filterRoster(input, role);
    expect(result.map((p) => p.userId)).toEqual(expected);
    expect(result).not.toBe(input);
    expect(input.map((p) => p.userId)).toEqual(['p1', 's1', 'p2']);
  });

  it.each(ROSTER_ROLES)('handles an empty roster for %s', (role) => {
    expect(filterRoster([], role)).toEqual([]);
  });
});

describe('parseRosterRole', () => {
  it.each([null, 'abc', 'NGUOI-LAM'])('defaults %s to all staff', (raw) => {
    expect(parseRosterRole(raw)).toBe('tat-ca');
  });

  it.each(ROSTER_ROLES)('accepts %s', (role) => {
    expect(parseRosterRole(role)).toBe(role);
  });
});

describe('cellState', () => {
  const shifts = [seg('u1', '08:00', '12:00'), seg('u1', '13:00', '17:00')];
  it.each([
    [8 * 60, 'worked'],
    [11 * 60 + 30, 'worked'],
    [12 * 60, 'off_shift'],
    [12 * 60 + 30, 'off_shift'],
    [13 * 60, 'worked'],
    [17 * 60, 'off_shift'],
  ])('row %i is %s', (row, state) => {
    expect(cellState(cell(row), shifts, [])).toBe(state);
  });
  it('approved all-day off wins over a shift', () => {
    expect(cellState(cell(9 * 60), shifts, [off('u1', 'approved')])).toBe('time_off');
  });
  it('pending off is a separate state', () => {
    expect(cellState(cell(9 * 60), shifts, [off('u1', 'pending')])).toBe('time_off_pending');
  });
  it.each(['rejected', 'cancelled'] as const)('ignores %s off', (status) => {
    expect(cellState(cell(9 * 60), shifts, [off('u1', status)])).toBe('worked');
  });
  it("ignores another person's off", () => {
    expect(cellState(cell(9 * 60), shifts, [off('u2', 'approved')])).toBe('worked');
  });
});

describe('placeAppointment', () => {
  it('09:00-10:30 starts at row 09:00 and spans 3', () => {
    expect(placeAppointment(appt())).toEqual({ rowStartMin: 540, span: 3 });
  });
  it('is at least one row', () => {
    expect(placeAppointment({ startsAt: at('09:00'), endsAt: at('09:10') }).span).toBe(1);
  });
  it('23:30 VN (16:30Z) lands on 23:30 of the VN date', () => {
    const a = appt({ startsAt: '2026-11-16T16:30:00Z', endsAt: '2026-11-16T17:00:00Z' });
    expect(vnMinutes(a.startsAt)).toBe(23 * 60 + 30);
    expect(placeAppointment(a).rowStartMin).toBe(23 * 60 + 30);
    const rows = gridRows(D, [], [a]);
    expect(rows.at(-1)?.label).toBe('23:30');
    expect(gridRows('2026-11-17', [], [a]).at(-1)?.label).toBe('19:30');
  });
});

describe('gridRows', () => {
  it('defaults to 08:00-20:00 in 30 minute steps', () => {
    const rows = gridRows(D, [], []);
    expect(rows[0]?.label).toBe('08:00');
    expect(rows.at(-1)?.label).toBe('19:30');
    expect(rows).toHaveLength(24);
  });
  it('extends to cover an early shift and a late appointment', () => {
    const rows = gridRows(D, [seg('u1', '06:15', '12:00')], [appt({ endsAt: at('21:10') })]);
    expect(rows[0]?.label).toBe('06:00');
    expect(rows.at(-1)?.label).toBe('21:00');
  });
});

describe('weekMatrix', () => {
  it('has 7 days from Monday with Sunday last and labels per segment', () => {
    const rows = weekMatrix(roster, [seg('u1', '08:00', '12:00'), seg('u1', '13:00', '17:00')], D);
    expect(rows[0]?.days.map((d) => d.date)).toEqual([
      '2026-11-16',
      '2026-11-17',
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
      '2026-11-21',
      '2026-11-22',
    ]);
    expect(rows[0]?.days[0]).toMatchObject({ labels: ['08:00–12:00', '13:00–17:00'], off: false });
    expect(rows[0]?.days[6]?.off).toBe(true);
    expect(rows[1]?.days.every((d) => d.off)).toBe(true);
  });
  it('empty roster gives no rows', () => {
    expect(weekMatrix([], [], D)).toEqual([]);
  });
});

describe('pickWeekDay', () => {
  const days = weekDates(D);

  it.each<[string, WeekPick | null, string, string]>([
    ['no pick, date in the week', null, '2026-11-18', '2026-11-18'],
    ['pick with the same anchor', { anchor: D, day: '2026-11-18' }, D, '2026-11-18'],
    ['pick from another week', { anchor: '2026-11-09', day: '2026-11-18' }, D, D],
    ['pick outside the week', { anchor: D, day: '2026-11-30' }, D, D],
    ['date outside the week, no pick', null, '2026-11-30', D],
  ])('returns the expected day for %s', (_, pick, date, expected) => {
    expect(pickWeekDay(days, pick, date)).toBe(expected);
  });
});

describe('mobileEntries', () => {
  it('lists per person sorted by start and keeps appointments in their own person', () => {
    const list = mobileEntries(
      roster,
      [seg('u1', '08:00', '12:00')],
      [],
      [
        appt(),
        appt({ id: 'a2', startsAt: at('08:30'), endsAt: at('09:00') }),
        appt({ id: 'a3', status: 'cancelled' }),
      ],
      D,
    );
    expect(list.map((p) => p.name)).toEqual(['An', 'Bình']);
    expect(list[0]?.state).toBe('worked');
    expect(list[0]?.entries.map((e) => e.kind)).toEqual(['shift', 'appointment', 'appointment']);
    expect(list[1]?.entries).toEqual([]);
    expect(list[1]?.state).toBe('off_shift');
  });
  it('marks time off and adds an unassigned group only when needed', () => {
    const list = mobileEntries(
      roster,
      [],
      [off('u1', 'pending')],
      [appt({ performerUserId: null })],
      D,
      'Chưa gán',
    );
    expect(list[0]).toMatchObject({ userId: null, name: 'Chưa gán' });
    expect(list.find((p) => p.userId === 'u1')?.state).toBe('time_off_pending');
  });
});
