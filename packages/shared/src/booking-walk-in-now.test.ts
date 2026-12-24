import { describe, expect, it } from 'vitest';
import type { AvailabilityInput } from './booking-availability.ts';
import { localDateTimeToUtcMs, utcMsToLocal } from './booking-time.ts';
import { evaluateNow } from './booking-walk-in-now.ts';

const DATE = '2026-11-16';
const WD = utcMsToLocal(localDateTimeToUtcMs(DATE, 0)).isoWeekday;
const at = (h: number, m = 0, date = DATE): number => localDateTimeToUtcMs(date, h * 60 + m);
const HALF_MINUTE = 30_000;

function base(over: Partial<AvailabilityInput> = {}): AvailabilityInput {
  return {
    date: DATE,
    now: at(10, 7) + HALF_MINUTE,
    openingHours: [{ weekday: WD, opensAt: '08:00', closesAt: '18:00' }],
    closureDates: [],
    minLeadMinutes: 0,
    maxAdvanceDays: 30,
    slotStepMinutes: 15,
    service: { durationMinutes: 60, cleanupMinutes: 15, requiresDoctor: false, resourceKind: null },
    resources: [],
    performers: [{ userId: 'p1', isDoctor: false }],
    appointments: [],
    holds: [],
    ...over,
  };
}

const appt = (o: Partial<AvailabilityInput['appointments'][number]> = {}) => ({
  id: 'a1',
  status: 'confirmed',
  performerUserId: 'p1',
  resourceId: null,
  startsAt: at(10),
  blockedUntil: at(11),
  ...o,
});
const hold = (o: Partial<AvailabilityInput['holds'][number]> = {}) => ({
  performerUserId: 'p1',
  resourceId: null,
  startsAt: at(10),
  blockedUntil: at(11),
  expiresAt: at(10, 15),
  releasedAt: null,
  ...o,
});
const withRooms = (over: Partial<AvailabilityInput> = {}) =>
  base({
    service: { ...base().service, resourceKind: 'bed' },
    resources: [
      { id: 'r1', kind: 'bed', capacity: 1 },
      { id: 'r2', kind: 'bed', capacity: 1 },
    ],
    ...over,
  });
const FREE = { userId: 'p1', free: true, overlappable: false };
const BUSY = { userId: 'p1', free: false, overlappable: true };
const BLOCKED = { userId: 'p1', free: false, overlappable: false };

describe('evaluateNow: refusal and performers', () => {
  it('cuts the start to the minute and reports a free performer', () => {
    expect(evaluateNow(base())).toEqual({
      startsAt: at(10, 7),
      refusal: null,
      performers: [FREE],
      freeResourceIds: [],
    });
  });
  it('ignores the lead time', () => {
    expect(evaluateNow(base({ minLeadMinutes: 60 }))?.refusal).toBeNull();
  });
  it('keeps the default choice possible while another performer is free', () => {
    const performers = [
      { userId: 'p2', isDoctor: false },
      { userId: 'p1', isDoctor: false },
    ];
    expect(evaluateNow(base({ performers, appointments: [appt()] }))).toMatchObject({
      refusal: null,
      performers: [{ userId: 'p2', free: true, overlappable: false }, BUSY],
    });
  });
  it.each<[string, Partial<AvailabilityInput>, string, object[]]>([
    ['the only performer is busy', { appointments: [appt()] }, 'SLOT_TAKEN', [BUSY]],
    ['the only performer is on hold', { holds: [hold()] }, 'SLOT_TAKEN', [BLOCKED]],
    [
      'it would end after closing',
      { now: at(16, 46) + HALF_MINUTE },
      'OUTSIDE_OPENING_HOURS',
      [BLOCKED],
    ],
    ['it is before opening', { now: at(7, 30) }, 'OUTSIDE_OPENING_HOURS', [BLOCKED]],
    [
      'nobody has a shift',
      { useShifts: true, branchId: 'b1', shifts: [] },
      'PERFORMER_OFF_SHIFT',
      [BLOCKED],
    ],
    ['there is no performer', { performers: [] }, 'PERFORMER_NOT_QUALIFIED', []],
  ])('refuses when %s', (_name, over, refusal, performers) => {
    expect(evaluateNow(base(over))).toMatchObject({ refusal, performers });
  });
  it('still accepts the last minute that ends exactly at closing', () => {
    expect(evaluateNow(base({ now: at(16, 45) + HALF_MINUTE }))?.refusal).toBeNull();
  });
});

describe('evaluateNow: rooms', () => {
  it('reports no room on a closed day', () => {
    expect(evaluateNow(withRooms({ closureDates: [DATE] }))).toMatchObject({
      refusal: 'OUTSIDE_OPENING_HOURS',
      freeResourceIds: [],
    });
  });
  it('leaves out a full room', () => {
    const appointments = [appt({ performerUserId: 'other', resourceId: 'r1' })];
    expect(evaluateNow(withRooms({ appointments }))).toMatchObject({
      refusal: null,
      freeResourceIds: ['r2'],
    });
  });
  it('refuses when every room is full although the performer is free', () => {
    const appointments = [
      appt({ performerUserId: 'other', resourceId: 'r1' }),
      appt({ id: 'a2', performerUserId: null, resourceId: 'r2' }),
    ];
    expect(evaluateNow(withRooms({ appointments }))).toMatchObject({
      refusal: 'SLOT_TAKEN',
      performers: [FREE],
      freeResourceIds: [],
    });
  });
  it('still reports a free room when every performer is busy', () => {
    const appointments = [appt({ resourceId: 'r2' })];
    expect(evaluateNow(withRooms({ appointments }))).toMatchObject({
      refusal: 'SLOT_TAKEN',
      performers: [BUSY],
      freeResourceIds: ['r1'],
    });
  });
});

describe('evaluateNow: input', () => {
  it('returns null when the date is not today', () => {
    expect(evaluateNow(base({ date: '2026-11-17' }))).toBeNull();
  });
  it('does not mutate the input', () => {
    const input = withRooms({
      minLeadMinutes: 60,
      appointments: [appt({ resourceId: 'r1' })],
      holds: [hold({ performerUserId: 'other', resourceId: 'r2' })],
    });
    const before = structuredClone(input);
    evaluateNow(input);
    expect(input).toEqual(before);
  });
});
