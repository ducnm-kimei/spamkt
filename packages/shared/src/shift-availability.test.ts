import { describe, expect, it } from 'vitest';
import {
  buildShiftPresence,
  findAffectedAppointments,
  intersectIntervals,
  localDatesCovering,
  mergeIntervals,
  subtractIntervals,
} from './shift-availability.ts';
import { localDateTimeToUtcMs } from './booking-time.ts';
import type { TimeInterval } from './booking-availability.ts';
import type {
  AffectedAppointmentInput,
  ShiftSegment,
  TimeOffWindow,
  WeeklyScheduleSegment,
} from './shift-availability.ts';

const iv = (startMs: number, endMs: number): TimeInterval => ({ startMs, endMs });

describe('shift interval operations', () => {
  it.each([
    [[iv(8, 10), iv(10, 12)], [iv(8, 12)]],
    [[iv(8, 12), iv(9, 10)], [iv(8, 12)]],
    [[iv(9, 9)], []],
    [[], []],
    [[iv(10, 12), iv(8, 10), iv(9, 11)], [iv(8, 12)]],
  ])('merges %j into %j', (input, output) => {
    const original = structuredClone(input);
    expect(mergeIntervals(input)).toEqual(output);
    expect(input).toEqual(original);
  });

  it.each([
    [[iv(8, 18)], [iv(10, 12)], [iv(8, 10), iv(12, 18)]],
    [[iv(8, 12)], [iv(8, 12)], []],
    [[iv(8, 12)], [iv(1, 20)], []],
    [[iv(8, 12)], [iv(9, 9)], [iv(8, 12)]],
  ])('subtracts %j minus %j into %j', (from, minus, expected) => {
    const originalFrom = structuredClone(from);
    const originalMinus = structuredClone(minus);
    expect(subtractIntervals(from, minus)).toEqual(expected);
    expect(from).toEqual(originalFrom);
    expect(minus).toEqual(originalMinus);
  });

  it.each([
    [[iv(8, 10)], [iv(10, 12)], []],
    [[iv(8, 8)], [iv(7, 9)], []],
    [[iv(8, 12)], [iv(9, 11)], [iv(9, 11)]],
    [[iv(8, 12), iv(13, 15)], [iv(9, 14)], [iv(9, 12), iv(13, 14)]],
  ])('intersects %j with %j into %j', (a, b, expected) => {
    expect(intersectIntervals(a, b)).toEqual(expected);
  });
});

it('builds presence only for branch shifts and keeps a fully-excused user as an empty entry', () => {
  const shifts: ShiftSegment[] = [
    { userId: 'p1', branchId: 'b1', startMs: 8, endMs: 12 },
    { userId: 'p1', branchId: 'b1', startMs: 12, endMs: 16 },
    { userId: 'p2', branchId: 'b2', startMs: 8, endMs: 16 },
  ];
  const timeOff: TimeOffWindow[] = [{ userId: 'p1', startMs: 8, endMs: 16, status: 'approved' }];
  expect(buildShiftPresence({ branchId: 'b1', shifts, timeOff })).toEqual({ p1: [] });
});

describe('findAffectedAppointments', () => {
  const shifts: ShiftSegment[] = [{ userId: 'p1', branchId: 'b1', startMs: 10, endMs: 20 }];
  const appointment = (over: Partial<AffectedAppointmentInput> = {}): AffectedAppointmentInput => ({
    id: 'a1',
    status: 'confirmed',
    performerUserId: 'p1',
    startsAt: 11,
    blockedUntil: 19,
    ...over,
  });
  const find = (
    appointments: AffectedAppointmentInput[],
    extra: Partial<Parameters<typeof findAffectedAppointments>[0]> = {},
  ) =>
    findAffectedAppointments({
      useShifts: true,
      branchId: 'b1',
      shifts,
      timeOff: [],
      appointments,
      ...extra,
    });

  it('leaves appointments contained in a shift alone and reports either edge as off-shift', () => {
    expect(find([appointment()])).toEqual([]);
    expect(find([appointment({ startsAt: 9 })])).toEqual([
      { appointmentId: 'a1', reason: 'off_shift' },
    ]);
    expect(find([appointment({ blockedUntil: 21 })])).toEqual([
      { appointmentId: 'a1', reason: 'off_shift' },
    ]);
  });

  it('prioritizes approved leave over off-shift and ignores other leave statuses', () => {
    const leave = (status: string): TimeOffWindow[] => [
      { userId: 'p1', startMs: 11, endMs: 12, status },
    ];
    expect(find([appointment({ startsAt: 9 })], { timeOff: leave('approved') })).toEqual([
      { appointmentId: 'a1', reason: 'time_off' },
    ]);
    expect(find([appointment()], { timeOff: leave('pending') })).toEqual([]);
  });

  it.each(['in_progress', 'proposed', 'cancelled', 'completed'])(
    'ignores %s appointments',
    (status) => {
      expect(find([appointment({ status })])).toEqual([]);
    },
  );

  it('checks checked-in appointments', () => {
    expect(find([appointment({ status: 'checked_in', startsAt: 9 })])).toEqual([
      { appointmentId: 'a1', reason: 'off_shift' },
    ]);
  });

  it('ignores unassigned appointments and all appointments when shifts are disabled', () => {
    expect(find([appointment({ performerUserId: null })])).toEqual([]);
    expect(find([appointment()], { useShifts: false })).toEqual([]);
  });

  it('checks branch shifts and sorts results by appointment id', () => {
    expect(
      find([appointment({ id: 'z', startsAt: 9 }), appointment({ id: 'a', blockedUntil: 21 })]),
    ).toEqual([
      { appointmentId: 'a', reason: 'off_shift' },
      { appointmentId: 'z', reason: 'off_shift' },
    ]);
    expect(
      find([appointment({ startsAt: 9 })], { shifts: [{ ...shifts[0]!, branchId: 'b2' }] }),
    ).toEqual([{ appointmentId: 'a1', reason: 'off_shift' }]);
  });
});

const lm = (date: string, h: number, m = 0, zone?: string): number =>
  localDateTimeToUtcMs(date, h * 60 + m, zone);

describe('localDatesCovering', () => {
  it.each([
    ['one full day', lm('2030-02-01', 0), lm('2030-02-02', 0), ['2030-02-01']],
    ['across midnight', lm('2030-02-01', 23), lm('2030-02-02', 1), ['2030-02-01', '2030-02-02']],
    ['empty range', lm('2030-02-01', 5), lm('2030-02-01', 5), []],
  ])('%s', (_name, from, to, expected) => {
    expect(localDatesCovering(from, to)).toEqual(expected);
  });

  it('stays correct across a DST change', () => {
    const zone = 'Europe/Berlin';
    expect(
      localDatesCovering(lm('2030-03-30', 12, 0, zone), lm('2030-04-01', 12, 0, zone), zone),
    ).toEqual(['2030-03-30', '2030-03-31', '2030-04-01']);
  });

  it('rejects ranges over 400 days', () => {
    expect(() => localDatesCovering(lm('2030-01-01', 0), lm('2031-06-01', 0))).toThrow(RangeError);
  });
});

describe('buildShiftPresence with weekly', () => {
  const D = '2030-02-01'; // Friday, ISO weekday 5
  const wk = (
    userId: string,
    branchId: string,
    weekday: number,
    startsLocal: string,
    endsLocal: string,
  ): WeeklyScheduleSegment => ({ userId, branchId, weekday, startsLocal, endsLocal });
  const seg = (start: number, end: number, branchId = 'b1'): ShiftSegment => ({
    userId: 'p1',
    branchId,
    startMs: start,
    endMs: end,
  });
  const run = (
    weekly: WeeklyScheduleSegment[],
    shifts: ShiftSegment[] = [],
    timeOff: TimeOffWindow[] = [],
  ) => buildShiftPresence({ branchId: 'b1', shifts, timeOff, weekly, dates: [D] });
  const day = [iv(lm(D, 8), lm(D, 20))];

  it('uses the weekly schedule of the matching weekday', () => {
    expect(run([wk('p1', 'b1', 5, '08:00', '20:00')]).p1).toEqual(day);
  });

  it('ignores other weekdays and other branches', () => {
    expect('p1' in run([wk('p1', 'b1', 4, '08:00', '20:00')])).toBe(false);
    expect('p1' in run([wk('p1', 'b2', 5, '08:00', '20:00')])).toBe(false);
  });

  it('lets a same-day exception shift replace the weekly schedule', () => {
    expect(run([wk('p1', 'b1', 5, '08:00', '20:00')], [seg(lm(D, 9), lm(D, 12))]).p1).toEqual([
      iv(lm(D, 9), lm(D, 12)),
    ]);
  });

  it('treats a shift at another branch the same day as the plan for the day', () => {
    const presence = run([wk('p1', 'b1', 5, '08:00', '20:00')], [seg(lm(D, 9), lm(D, 12), 'b2')]);
    expect(presence.p1 ?? []).toEqual([]);
  });

  it('keeps the weekly schedule when the exception shift is on another day', () => {
    const result = run(
      [wk('p1', 'b1', 5, '08:00', '20:00')],
      [seg(lm('2030-02-02', 9), lm('2030-02-02', 12))],
    ).p1;
    expect(result).toHaveLength(2);
    expect(result).toEqual(
      expect.arrayContaining([...day, iv(lm('2030-02-02', 9), lm('2030-02-02', 12))]),
    );
  });

  it('keeps a gap between two weekly segments', () => {
    expect(
      run([wk('p1', 'b1', 5, '08:00', '12:00'), wk('p1', 'b1', 5, '13:00', '17:00')]).p1,
    ).toEqual([iv(lm(D, 8), lm(D, 12)), iv(lm(D, 13), lm(D, 17))]);
  });

  it('merges touching weekly segments', () => {
    expect(
      run([wk('p1', 'b1', 5, '08:00', '14:00'), wk('p1', 'b1', 5, '14:00', '20:00')]).p1,
    ).toEqual(day);
  });

  it('subtracts approved leave only', () => {
    const weekly = [wk('p1', 'b1', 5, '08:00', '20:00')];
    const leave = (status: string): TimeOffWindow => ({
      userId: 'p1',
      startMs: lm(D, 8),
      endMs: lm(D, 14),
      status,
    });
    expect(run(weekly, [], [leave('approved')]).p1).toEqual([iv(lm(D, 14), lm(D, 20))]);
    expect(run(weekly, [], [leave('pending')]).p1).toEqual(day);
  });

  it('requires dates when weekly is given', () => {
    expect(() =>
      buildShiftPresence({
        branchId: 'b1',
        shifts: [],
        timeOff: [],
        weekly: [wk('p1', 'b1', 5, '08:00', '20:00')],
      }),
    ).toThrow(RangeError);
  });

  it('keeps the legacy result when weekly is absent', () => {
    const shifts = [seg(lm(D, 9), lm(D, 12))];
    const timeOff: TimeOffWindow[] = [];
    expect(buildShiftPresence({ branchId: 'b1', shifts, timeOff })).toEqual(
      buildShiftPresence({ branchId: 'b1', shifts, timeOff, weekly: [], dates: [D] }),
    );
  });
});

describe('findAffectedAppointments with weekly', () => {
  const D = '2030-02-01';
  const weekly: WeeklyScheduleSegment[] = [
    { userId: 'p1', branchId: 'b1', weekday: 5, startsLocal: '08:00', endsLocal: '18:00' },
  ];
  const appt = (h: number): AffectedAppointmentInput => ({
    id: 'a1',
    status: 'confirmed',
    performerUserId: 'p1',
    startsAt: lm(D, h),
    blockedUntil: lm(D, h + 1),
  });
  const find = (a: AffectedAppointmentInput, shifts: ShiftSegment[] = []) =>
    findAffectedAppointments({
      useShifts: true,
      branchId: 'b1',
      shifts,
      timeOff: [],
      weekly,
      dates: [D],
      appointments: [a],
    });

  it('accepts an appointment inside the weekly schedule', () => {
    expect(find(appt(10))).toEqual([]);
  });

  it('flags an appointment outside the weekly schedule', () => {
    expect(find(appt(20))).toEqual([{ appointmentId: 'a1', reason: 'off_shift' }]);
  });

  it('flags an appointment outside an exception shift', () => {
    const shift: ShiftSegment = {
      userId: 'p1',
      branchId: 'b1',
      startMs: lm(D, 8),
      endMs: lm(D, 12),
    };
    expect(find(appt(15), [shift])).toEqual([{ appointmentId: 'a1', reason: 'off_shift' }]);
  });
});
