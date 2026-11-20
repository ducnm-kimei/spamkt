import { describe, expect, it } from 'vitest';
import {
  buildShiftPresence,
  findAffectedAppointments,
  intersectIntervals,
  mergeIntervals,
  subtractIntervals,
} from './shift-availability.ts';
import type { TimeInterval } from './booking-availability.ts';
import type {
  AffectedAppointmentInput,
  ShiftSegment,
  TimeOffWindow,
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
