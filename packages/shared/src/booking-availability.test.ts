import { describe, expect, it } from 'vitest';
import {
  computeAvailableSlots,
  evaluateSlot,
  explainNoSlots,
  isHoldActive,
  isPerformerOnShift,
  isStartAllowed,
  overlapConflictIds,
  NO_SLOT_REASONS,
  type AvailabilityInput,
  type NoSlotReason,
} from './booking-availability.ts';
import { localDateTimeToUtcMs, localDayUtcRange, utcMsToLocal } from './booking-time.ts';
import type { ShiftSegment, TimeOffWindow, WeeklyScheduleSegment } from './shift-availability.ts';

const DATE = '2026-11-16';
const WD = utcMsToLocal(localDateTimeToUtcMs(DATE, 0)).isoWeekday;
const MIN = 60_000;
const at = (h: number, m = 0, date = DATE): number => localDateTimeToUtcMs(date, h * 60 + m);
const NOW = at(0, 0, '2026-11-10');

function base(over: Partial<AvailabilityInput> = {}): AvailabilityInput {
  return {
    date: DATE,
    now: NOW,
    openingHours: [{ weekday: WD, opensAt: '08:00', closesAt: '18:00' }],
    closureDates: [],
    minLeadMinutes: 60,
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

const starts = (i: AvailabilityInput): number[] => computeAvailableSlots(i).map((s) => s.startsAt);
const appt = (startsAt: number, blockedUntil: number, o: Record<string, unknown> = {}) => ({
  id: 'a1',
  status: 'confirmed',
  performerUserId: 'p1',
  resourceId: null,
  startsAt,
  blockedUntil,
  ...o,
});
const hold = (expiresAt: number, o: Record<string, unknown> = {}) => ({
  performerUserId: 'p1',
  resourceId: null,
  startsAt: at(10),
  blockedUntil: at(11, 15),
  expiresAt,
  releasedAt: null,
  ...o,
});

describe('opening hours boundaries', () => {
  it('first slot at opensAt, last slot ends with blockedUntil === closesAt', () => {
    const s = starts(base());
    expect(s[0]).toBe(at(8));
    expect(s.at(-1)).toBe(at(16, 45));
    expect(computeAvailableSlots(base()).at(-1)!.blockedUntil).toBe(at(18));
  });
  it.each([
    ['at opensAt', at(8), true],
    ['one step before opensAt', at(7, 45), false],
    ['blockedUntil equals closesAt', at(16, 45), true],
    ['one step later spills past closesAt', at(17), false],
  ])('evaluateSlot %s', (_n, t, ok) => {
    expect(evaluateSlot(base(), t) !== null).toBe(ok);
  });
});

describe('cleanup against the next appointment', () => {
  const next = (from: number) => [appt(from, from + 75 * MIN, { id: 'n' })];
  it('touching blockedUntil is valid', () => {
    expect(evaluateSlot(base({ appointments: next(at(11, 15)) }), at(10))).not.toBeNull();
  });
  it('next appointment 5 minutes earlier conflicts', () => {
    expect(evaluateSlot(base({ appointments: next(at(11, 10)) }), at(10))).toBeNull();
  });
  it('cleanup pushing the last slot past closing excludes it', () => {
    expect(starts(base())).not.toContain(at(17));
    expect(starts(base({ service: { ...base().service, cleanupMinutes: 0 } }))).toContain(at(17));
  });
});

describe('two opening intervals', () => {
  const two = base({
    openingHours: [
      { weekday: WD, opensAt: '08:00', closesAt: '12:00' },
      { weekday: WD, opensAt: '14:00', closesAt: '18:00' },
    ],
  });
  it('no slot in or across the gap, morning edge exact', () => {
    const s = starts(two);
    expect(s.filter((t) => t > at(10, 45) && t < at(14))).toEqual([]);
    expect(s).toContain(at(10, 45));
    expect(s).toContain(at(14));
  });
  it('a weekday without a row is closed', () => {
    expect(
      starts(
        base({ openingHours: [{ weekday: (WD % 7) + 1, opensAt: '08:00', closesAt: '18:00' }] }),
      ),
    ).toEqual([]);
  });
});

it('closure date yields no slots', () => {
  expect(computeAvailableSlots(base({ closureDates: [DATE] }))).toEqual([]);
});

describe('holds', () => {
  it.each([
    ['expiresAt === now is free', NOW, null, true],
    ['expiresAt === now + 1 is busy', NOW + 1, null, false],
    ['released hold is free', NOW + 1000, NOW - 1, true],
  ])('%s', (_n, expiresAt, releasedAt, free) => {
    const h = hold(expiresAt, { releasedAt });
    expect(evaluateSlot(base({ holds: [h] }), at(10)) !== null).toBe(free);
  });
  it('isHoldActive follows the same rule', () => {
    expect(isHoldActive({ releasedAt: null, expiresAt: NOW }, NOW)).toBe(false);
    expect(isHoldActive({ releasedAt: null, expiresAt: NOW + 1 }, NOW)).toBe(true);
    expect(isHoldActive({ releasedAt: 1, expiresAt: NOW + 1 }, NOW)).toBe(false);
  });
});

describe('lead time and advance window', () => {
  const now = at(9, 0, '2026-11-16');
  const i = base({ now, date: DATE, minLeadMinutes: 60, maxAdvanceDays: 1 });
  it.each([
    ['exactly now + min', now + 60 * MIN, true],
    ['1 ms before now + min', now + 60 * MIN - 1, false],
    ['exactly now + max', now + 86_400_000, true],
    ['1 ms after now + max', now + 86_400_000 + 1, false],
  ])('%s', (_n, t, ok) => {
    const open = { ...i, openingHours: [{ weekday: WD, opensAt: '00:00', closesAt: '23:59' }] };
    const d = utcMsToLocal(t);
    const inp = {
      ...open,
      date: d.date,
      openingHours: [{ weekday: d.isoWeekday, opensAt: '00:00', closesAt: '23:59' }],
    };
    expect(evaluateSlot(inp, t) !== null).toBe(ok);
  });
});

describe('resources', () => {
  const svc = { ...base().service, resourceKind: 'room' };
  const res = [
    { id: 'r2', kind: 'room', capacity: 1 },
    { id: 'r1', kind: 'room', capacity: 1 },
    { id: 'x1', kind: 'chair', capacity: 1 },
  ];
  const full = (id: string) =>
    appt(at(10), at(11, 15), { id: `b-${id}`, performerUserId: `o-${id}`, resourceId: id });
  const i = (over: Partial<AvailabilityInput> = {}) =>
    base({ service: svc, resources: res, ...over });
  it('suggests smallest free id; same-kind ids only', () => {
    const s = evaluateSlot(i(), at(10))!;
    expect(s.suggestedResourceId).toBe('r1');
    expect(s.freeResourceIds).toEqual(['r1', 'r2']);
  });
  it('first busy suggests second; all busy no slot', () => {
    expect(evaluateSlot(i({ appointments: [full('r1')] }), at(10))!.suggestedResourceId).toBe('r2');
    expect(evaluateSlot(i({ appointments: [full('r1'), full('r2')] }), at(10))).toBeNull();
  });
  it('capacity 2 allows one overlap but not two', () => {
    const cap = [{ id: 'r1', kind: 'room', capacity: 2 }];
    expect(evaluateSlot(i({ resources: cap, appointments: [full('r1')] }), at(10))).not.toBeNull();
    expect(
      evaluateSlot(
        i({
          resources: cap,
          appointments: [full('r1'), { ...full('r1'), id: 'z', performerUserId: 'o-z' }],
        }),
        at(10),
      ),
    ).toBeNull();
  });
  it('no resource of the kind means no slot; null kind needs none', () => {
    expect(starts(i({ resources: [res[2]!] }))).toEqual([]);
    const s = evaluateSlot(base({ resources: res }), at(10))!;
    expect(s.suggestedResourceId).toBeNull();
    expect(s.freeResourceIds).toEqual([]);
  });
});

describe('performers', () => {
  const two = [
    { userId: 'p2', isDoctor: true },
    { userId: 'p1', isDoctor: false },
  ];
  const busy = (id: string) => [appt(at(10), at(11, 15), { performerUserId: id })];
  it('preferred busy: no slot even if another is free', () => {
    expect(
      evaluateSlot(
        base({ performers: two, preferredPerformerId: 'p1', appointments: busy('p1') }),
        at(10),
      ),
    ).toBeNull();
  });
  it('preferred free: only that performer', () => {
    const s = evaluateSlot(base({ performers: two, preferredPerformerId: 'p2' }), at(10))!;
    expect(s.freePerformerIds).toEqual(['p2']);
    expect(s.suggestedPerformerId).toBe('p2');
  });
  it('preferred not eligible: empty', () => {
    expect(computeAvailableSlots(base({ performers: two, preferredPerformerId: 'ghost' }))).toEqual(
      [],
    );
  });
  it('busy at another branch still blocks (resource differs)', () => {
    const i = base({
      appointments: [appt(at(10), at(11, 15), { resourceId: 'other-branch-room' })],
    });
    expect(evaluateSlot(i, at(10))).toBeNull();
  });
  it('requiresDoctor lists only doctors', () => {
    const s = evaluateSlot(
      base({ performers: two, service: { ...base().service, requiresDoctor: true } }),
      at(10),
    )!;
    expect(s.freePerformerIds).toEqual(['p2']);
  });
  it('suggests smallest userId among free', () => {
    expect(evaluateSlot(base({ performers: two }), at(10))!.suggestedPerformerId).toBe('p1');
    expect(
      evaluateSlot(base({ performers: two, appointments: busy('p1') }), at(10))!
        .suggestedPerformerId,
    ).toBe('p2');
  });
});

describe('statuses and exclusion', () => {
  it('pending occupies, proposed does not', () => {
    expect(
      evaluateSlot(
        base({ appointments: [appt(at(10), at(11, 15), { status: 'pending' })] }),
        at(10),
      ),
    ).toBeNull();
    expect(
      evaluateSlot(
        base({ appointments: [appt(at(10), at(11, 15), { status: 'proposed' })] }),
        at(10),
      ),
    ).not.toBeNull();
  });
  it('excludeAppointmentId ignores that appointment only', () => {
    const a = [appt(at(10), at(11, 15))];
    expect(
      evaluateSlot(base({ appointments: a, excludeAppointmentId: 'a1' }), at(10)),
    ).not.toBeNull();
    expect(evaluateSlot(base({ appointments: a, excludeAppointmentId: 'zz' }), at(10))).toBeNull();
  });
});

describe('performerPresence', () => {
  const two = [
    { userId: 'p1', isDoctor: false },
    { userId: 'p2', isDoctor: false },
  ];
  const i = base({
    performers: two,
    performerPresence: { p1: [{ startMs: at(9), endMs: at(12) }] },
  });
  it.each([
    ['inside presence keeps p1', at(9), ['p1', 'p2']],
    ['ends exactly at presence end keeps p1', at(10, 45), ['p1', 'p2']],
    ['outside presence drops p1', at(13), ['p2']],
    ['straddling presence end drops p1', at(11), ['p2']],
  ])('%s', (_n, t, ids) => {
    expect(evaluateSlot(i, t)!.freePerformerIds).toEqual(ids);
  });
});

describe('determinism and purity', () => {
  it('shuffled inputs give identical output and inputs are not mutated', () => {
    const rs = [
      { id: 'r1', kind: 'room', capacity: 1 },
      { id: 'r2', kind: 'room', capacity: 1 },
    ];
    const ps = [
      { userId: 'p1', isDoctor: false },
      { userId: 'p2', isDoctor: false },
      { userId: 'p3', isDoctor: false },
    ];
    const as = [
      appt(at(9), at(10, 15), { id: 'a', resourceId: 'r1' }),
      appt(at(11), at(12, 15), { id: 'b', performerUserId: 'p2', resourceId: 'r2' }),
    ];
    const hs = [
      hold(NOW + 5, { performerUserId: 'p3' }),
      hold(NOW + 9, { startsAt: at(14), blockedUntil: at(15, 15) }),
    ];
    const svc = { ...base().service, resourceKind: 'room' };
    const a = base({ service: svc, resources: rs, performers: ps, appointments: as, holds: hs });
    const b = base({
      service: svc,
      resources: [...rs].reverse(),
      performers: [...ps].reverse(),
      appointments: [...as].reverse(),
      holds: [...hs].reverse(),
    });
    const before = structuredClone(a);
    expect(computeAvailableSlots(b)).toEqual(computeAvailableSlots(a));
    expect(a).toEqual(before);
  });
});

it('local day crossing a UTC month boundary', () => {
  const date = '2026-12-01';
  const wd = utcMsToLocal(localDateTimeToUtcMs(date, 0)).isoWeekday;
  const i = base({
    date,
    openingHours: [{ weekday: wd, opensAt: '00:00', closesAt: '23:00' }],
    service: { ...base().service, durationMinutes: 45, cleanupMinutes: 15 },
  });
  expect(computeAvailableSlots(i)[0]!.startsAt).toBe(Date.UTC(2026, 10, 30, 17, 0));
  const blocked = base({
    ...i,
    appointments: [appt(Date.UTC(2026, 10, 30, 17, 0), Date.UTC(2026, 10, 30, 18, 0))],
  });
  expect(computeAvailableSlots(blocked)[0]!.startsAt).toBe(Date.UTC(2026, 10, 30, 18, 0));
});

describe('empty and invalid input', () => {
  it('no performers gives []', () => {
    expect(computeAvailableSlots(base({ performers: [] }))).toEqual([]);
  });
  it.each([
    ['step 0', { slotStepMinutes: 0 }],
    [
      'duration 0',
      {
        service: {
          durationMinutes: 0,
          cleanupMinutes: 0,
          requiresDoctor: false,
          resourceKind: null,
        },
      },
    ],
    ['bad hours', { openingHours: [{ weekday: WD, opensAt: '8am', closesAt: '18:00' }] }],
  ])('%s throws RangeError', (_n, over) => {
    expect(() => computeAvailableSlots(base(over))).toThrow(RangeError);
  });
});

describe('shift-aware availability', () => {
  const segment = (start: number, end: number, branchId = 'b1', userId = 'p1'): ShiftSegment => ({
    userId,
    branchId,
    startMs: start,
    endMs: end,
  });
  const leave = (
    start: number,
    end: number,
    status = 'approved',
    userId = 'p1',
  ): TimeOffWindow => ({
    userId,
    startMs: start,
    endMs: end,
    status,
  });
  const shifted = (over: Partial<AvailabilityInput> = {}) =>
    base({ useShifts: true, branchId: 'b1', shifts: [], timeOff: [], ...over });

  it('limits slots to a shift, including its exact cleanup boundary', () => {
    const s = starts(shifted({ shifts: [segment(at(9), at(12))] }));
    expect(s[0]).toBe(at(9));
    expect(s.at(-1)).toBe(at(10, 45));
    expect(evaluateSlot(shifted({ shifts: [segment(at(9), at(12))] }), at(11))).toBeNull();
  });

  it('does not bridge a shift gap; touching shifts merge', () => {
    const split = shifted({ shifts: [segment(at(9), at(12)), segment(at(14), at(17))] });
    expect(starts(split)).not.toContain(at(11));
    expect(starts(split).some((start) => start >= at(12) && start < at(14))).toBe(false);
    expect(evaluateSlot(split, at(14))).not.toBeNull();
    expect(
      evaluateSlot(
        shifted({ shifts: [segment(at(8), at(12)), segment(at(12), at(16))] }),
        at(11, 30),
      ),
    ).not.toBeNull();
  });

  it('subtracts approved hourly leave only', () => {
    const shifts = [segment(at(9), at(17))];
    const approved = starts(shifted({ shifts, timeOff: [leave(at(10), at(11))] }));
    expect(approved[0]).toBe(at(11));
    expect(approved.at(-1)).toBe(at(15, 45));
    for (const status of ['pending', 'rejected', 'cancelled']) {
      expect(starts(shifted({ shifts, timeOff: [leave(at(10), at(11), status)] }))[0]).toBe(at(9));
    }
  });

  it('removes a full-day leave for one performer without affecting another', () => {
    const [from, until] = localDayUtcRange(DATE);
    const input = shifted({
      performers: [
        { userId: 'p1', isDoctor: false },
        { userId: 'p2', isDoctor: false },
      ],
      shifts: [segment(at(8), at(18), 'b1', 'p1'), segment(at(8), at(18), 'b1', 'p2')],
      timeOff: [leave(from, until)],
    });
    expect(computeAvailableSlots(input).every((slot) => slot.freePerformerIds.includes('p2'))).toBe(
      true,
    );
    expect(computeAvailableSlots(input).some((slot) => slot.freePerformerIds.includes('p1'))).toBe(
      false,
    );
  });

  it('does not make a performer without a branch shift available', () => {
    const input = shifted({
      performers: [
        { userId: 'p1', isDoctor: false },
        { userId: 'p2', isDoctor: false },
      ],
      shifts: [segment(at(8), at(18))],
    });
    expect(
      computeAvailableSlots(input).every((slot) => !slot.freePerformerIds.includes('p2')),
    ).toBe(true);
  });

  it('uses only branch shifts and still blocks appointments across branches', () => {
    const otherBranch = shifted({ shifts: [segment(at(8), at(18), 'b2')] });
    expect(evaluateSlot(otherBranch, at(10))).toBeNull();
    expect(
      evaluateSlot(
        shifted({ shifts: [segment(at(8), at(18), 'b2'), segment(at(8), at(18), 'b1')] }),
        at(10),
      ),
    ).not.toBeNull();
    const withBranchShift = shifted({
      shifts: [segment(at(8), at(18), 'b2'), segment(at(8), at(18), 'b1')],
      appointments: [appt(at(10), at(11, 15), { resourceId: 'other-branch-room' })],
    });
    expect(evaluateSlot(withBranchShift, at(10))).toBeNull();
    expect(
      evaluateSlot(
        shifted({ shifts: [segment(at(8), at(18))], timeOff: [leave(at(10), at(11))] }),
        at(10),
      ),
    ).toBeNull();
  });

  it('compares overnight UTC shifts by epoch time', () => {
    const date = '2026-11-16';
    const input = shifted({
      date,
      openingHours: [{ weekday: WD, opensAt: '05:00', closesAt: '18:00' }],
      shifts: [segment(at(5), at(9))],
    });
    expect(evaluateSlot(input, at(5))).not.toBeNull();
    expect(evaluateSlot(input, at(6, 30))).not.toBeNull();
  });

  it('keeps evaluateSlot consistent with the generated grid and rejects off-shift starts', () => {
    const input = shifted({ shifts: [segment(at(9), at(12))] });
    for (const slot of computeAvailableSlots(input))
      expect(evaluateSlot(input, slot.startsAt)).not.toBeNull();
    expect(evaluateSlot(input, at(8))).toBeNull();
  });

  it('intersects shift presence with caller presence', () => {
    const input = shifted({
      shifts: [segment(at(8), at(18))],
      performerPresence: { p1: [{ startMs: at(9), endMs: at(12) }] },
    });
    expect(starts(input)[0]).toBe(at(9));
    expect(starts(input).at(-1)).toBe(at(10, 45));
  });

  it('ignores shift inputs unless useShifts is true and requires branchId when enabled', () => {
    const s4 = base();
    const ignored = base({
      useShifts: false,
      branchId: 'b1',
      shifts: [segment(at(9), at(10))],
      timeOff: [leave(at(8), at(18))],
    });
    expect(computeAvailableSlots(ignored)).toEqual(computeAvailableSlots(s4));
    expect(() => computeAvailableSlots(base({ useShifts: true }))).toThrow(RangeError);
    expect(() => evaluateSlot(base({ useShifts: true }), at(10))).toThrow(RangeError);
  });

  it.each([
    ['undefined useShifts with no shift', base(), at(11, 15), at(12), true, 'p1'],
    ['false useShifts with no shift', base({ useShifts: false }), at(11, 15), at(12), true, 'p1'],
    [
      'shift end is the exclusive boundary',
      shifted({ shifts: [segment(at(9), at(12))] }),
      at(11, 15),
      at(12),
      true,
      'p1',
    ],
    [
      'frame overlaps shift end',
      shifted({ shifts: [segment(at(9), at(12))] }),
      at(11, 30),
      at(12, 15),
      false,
      'p1',
    ],
    [
      'touching shift intervals cover one frame',
      shifted({ shifts: [segment(at(9), at(10)), segment(at(10), at(11))] }),
      at(9, 45),
      at(10, 15),
      true,
      'p1',
    ],
    [
      'shift at another branch does not count',
      shifted({ shifts: [segment(at(9), at(12), 'b2')] }),
      at(10),
      at(10, 30),
      false,
      'p1',
    ],
    [
      'approved leave overlapping the frame removes coverage',
      shifted({
        shifts: [segment(at(9), at(12))],
        timeOff: [leave(at(10), at(10, 30))],
      }),
      at(9, 45),
      at(10, 15),
      false,
      'p1',
    ],
    [
      'approved leave ending at start does not overlap',
      shifted({
        shifts: [segment(at(9), at(12))],
        timeOff: [leave(at(9, 30), at(10))],
      }),
      at(10),
      at(10, 30),
      true,
      'p1',
    ],
    ...(['pending', 'rejected'] as const).map(
      (status) =>
        [
          `${status} leave does not remove coverage`,
          shifted({
            shifts: [segment(at(9), at(12))],
            timeOff: [leave(at(10), at(10, 30), status)],
          }),
          at(10),
          at(10, 30),
          true,
          'p1',
        ] as const,
    ),
    [
      'unknown performer has no shift presence',
      shifted({ shifts: [segment(at(9), at(12))] }),
      at(10),
      at(10, 30),
      false,
      'missing',
    ],
  ] as const)('%s', (_name, input, from, until, expected, userId) => {
    expect(isPerformerOnShift(input, userId, from, until)).toBe(expected);
  });
});

describe('weekly schedule availability', () => {
  const wk = (startsLocal: string, endsLocal: string, over = {}): WeeklyScheduleSegment => ({
    userId: 'p1',
    branchId: 'b1',
    weekday: WD,
    startsLocal,
    endsLocal,
    ...over,
  });
  const seg = (start: number, end: number, branchId = 'b1'): ShiftSegment => ({
    userId: 'p1',
    branchId,
    startMs: start,
    endMs: end,
  });
  const weekly = (over: Partial<AvailabilityInput> = {}) =>
    base({
      useShifts: true,
      branchId: 'b1',
      shifts: [],
      timeOff: [],
      weeklySchedule: [wk('09:00', '12:00')],
      ...over,
    });

  it('limits slots to the weekly segment, including its cleanup boundary', () => {
    const s = starts(weekly());
    expect(s[0]).toBe(at(9));
    expect(s.at(-1)).toBe(at(10, 45));
  });

  it('does not bridge a gap between two weekly segments', () => {
    const s = starts(weekly({ weeklySchedule: [wk('09:00', '11:00'), wk('13:00', '15:00')] }));
    expect(s.length).toBeGreaterThan(0);
    expect(s.some((start) => start + 75 * MIN > at(11) && start < at(13))).toBe(false);
  });

  it('prefers an exception shift at the branch over the weekly schedule', () => {
    const s = starts(weekly({ shifts: [seg(at(10), at(11, 15))] }));
    expect(s).toEqual([at(10)]);
  });

  it('gives no slots when the exception shift is at another branch', () => {
    expect(starts(weekly({ shifts: [seg(at(10), at(12), 'b2')] }))).toEqual([]);
  });

  it('subtracts approved half-day leave', () => {
    const s = starts(
      weekly({
        weeklySchedule: [wk('09:00', '17:00')],
        timeOff: [{ userId: 'p1', startMs: at(9), endMs: at(13), status: 'approved' }],
      }),
    );
    expect(s[0]).toBe(at(13));
  });

  it('ignores weeklySchedule unless useShifts is true', () => {
    expect(computeAvailableSlots(base({ weeklySchedule: [wk('09:00', '10:00')] }))).toEqual(
      computeAvailableSlots(base()),
    );
  });

  it('pins performers by the weekly schedule', () => {
    const input = weekly();
    expect(isPerformerOnShift(input, 'p1', at(9), at(10, 15))).toBe(true);
    expect(isPerformerOnShift(input, 'p1', at(11), at(12, 15))).toBe(false);
  });

  it('explains no_shift when no weekly segment matches the weekday', () => {
    const other = wk('09:00', '17:00', { weekday: (WD % 7) + 1 });
    expect(explainNoSlots(weekly({ weeklySchedule: [other] }))).toBe('no_shift');
  });

  it('explains fully_booked when the weekly schedule is full of appointments', () => {
    expect(
      explainNoSlots(
        weekly({ weeklySchedule: [wk('09:00', '17:00')], appointments: [appt(at(9), at(17))] }),
      ),
    ).toBe('fully_booked');
  });
});

describe('explainNoSlots', () => {
  const ca = (userId: string, from: number, to: number, branchId = 'b1'): ShiftSegment => ({
    userId,
    branchId,
    startMs: from,
    endMs: to,
  });
  const shifted = (over: Partial<AvailabilityInput> = {}): Partial<AvailabilityInput> => ({
    useShifts: true,
    branchId: 'b1',
    shifts: [],
    timeOff: [],
    ...over,
  });
  const service = base().service;
  const bed = { ...service, resourceKind: 'bed' };
  const doctor = { ...service, requiresDoctor: true };
  const [dayStart, dayEnd] = localDayUtcRange(DATE);

  const cases: [string, Partial<AvailabilityInput>, NoSlotReason | null][] = [
    ['default has slots', {}, null],
    ['past day', { now: at(0, 0, '2026-11-20') }, 'date_out_of_range'],
    ['beyond max advance', { maxAdvanceDays: 3 }, 'date_out_of_range'],
    ['today after the last bookable start', { now: at(17, 30) }, 'date_out_of_range'],
    [
      'past day wins over missing opening hours',
      { now: at(0, 0, '2026-11-20'), openingHours: [] },
      'date_out_of_range',
    ],
    ['no opening hours at all', { openingHours: [] }, 'no_opening_hours'],
    ['closure date', { closureDates: [DATE] }, 'branch_closed'],
    [
      'weekday not open',
      { openingHours: [{ weekday: (WD % 7) + 1, opensAt: '08:00', closesAt: '18:00' }] },
      'branch_closed',
    ],
    [
      'service longer than opening hours',
      { openingHours: [{ weekday: WD, opensAt: '08:00', closesAt: '09:00' }] },
      'service_exceeds_hours',
    ],
    ['no resource at all', { service: bed, resources: [] }, 'no_resource'],
    [
      'only a resource of another kind',
      { service: bed, resources: [{ id: 'r1', kind: 'room', capacity: 1 }] },
      'no_resource',
    ],
    ['doctor required, none is a doctor', { service: doctor }, 'no_doctor'],
    ['doctor required, no performers', { service: doctor, performers: [] }, 'no_doctor'],
    ['no performers', { performers: [] }, 'no_performer'],
    ['preferred performer unknown', { preferredPerformerId: 'other' }, 'no_performer'],
    ['no shifts', shifted(), 'no_shift'],
    ['shift too short', shifted({ shifts: [ca('p1', at(8), at(8, 30))] }), 'no_shift'],
    ['shift at another branch', shifted({ shifts: [ca('p1', at(8), at(18), 'b2')] }), 'no_shift'],
    [
      'approved leave all day',
      shifted({
        shifts: [ca('p1', at(8), at(18))],
        timeOff: [{ userId: 'p1', startMs: dayStart, endMs: dayEnd, status: 'approved' }],
      }),
      'no_shift',
    ],
    ['booked all day', { appointments: [appt(at(8), at(18))] }, 'fully_booked'],
    [
      'bed held all day by another performer',
      {
        service: bed,
        resources: [{ id: 'r1', kind: 'bed', capacity: 1 }],
        appointments: [appt(at(8), at(18), { performerUserId: 'other', resourceId: 'r1' })],
      },
      'fully_booked',
    ],
  ];

  it.each(cases)('%s', (_name, over, expected) => {
    expect(explainNoSlots(base(over))).toBe(expected);
  });

  it('the table covers every reason code', () => {
    const covered = new Set(cases.map(([, , reason]) => reason));
    expect(NO_SLOT_REASONS.filter((reason) => !covered.has(reason))).toEqual([]);
  });
});

describe('ignoreOverlap (S18-02a)', () => {
  const busy = [appt(at(10), at(11, 15))];
  const bed = {
    durationMinutes: 60,
    cleanupMinutes: 15,
    requiresDoctor: false,
    resourceKind: 'room',
  };
  const roomApp = (id: string) =>
    appt(at(10), at(11, 15), { id, performerUserId: 'other', resourceId: 'r1' });
  it('block keeps the performer busy; ignoreOverlap frees them', () => {
    expect(starts(base({ appointments: busy }))).not.toContain(at(10));
    const ignored = base({ appointments: busy, ignoreOverlap: true });
    expect(starts(ignored)).toContain(at(10));
    expect(evaluateSlot(ignored, at(10))!.freePerformerIds).toContain('p1');
  });
  it('excludeAppointmentId alone still frees the slot in block mode', () => {
    expect(starts(base({ appointments: busy, excludeAppointmentId: 'a1' }))).toContain(at(10));
  });
  it('resource capacity: ignoreOverlap ignores appointments', () => {
    const room = (capacity: number, appointments: ReturnType<typeof roomApp>[]) => ({
      service: bed,
      resources: [{ id: 'r1', kind: 'room', capacity }],
      appointments,
    });
    const one = base(room(1, [roomApp('x')]));
    expect(starts(one)).not.toContain(at(10));
    const free = evaluateSlot({ ...one, ignoreOverlap: true }, at(10));
    expect(free?.freeResourceIds).toEqual(['r1']);
    const half = room(2, [roomApp('x')]);
    expect(starts(base(half))).toEqual(starts(base({ ...half, ignoreOverlap: true })));
    const full = room(2, [roomApp('x'), roomApp('y')]);
    expect(starts(base(full))).not.toContain(at(10));
    expect(starts(base({ ...full, ignoreOverlap: true }))).toContain(at(10));
  });
  it('active holds still block in both modes; expired or released holds do not', () => {
    for (const ignoreOverlap of [false, true]) {
      const withHold = (h: ReturnType<typeof hold>) => base({ holds: [h], ignoreOverlap });
      expect(starts(withHold(hold(NOW + 10 * MIN)))).not.toContain(at(10));
      expect(starts(withHold(hold(NOW - MIN)))).toContain(at(10));
      expect(starts(withHold(hold(NOW + 10 * MIN, { releasedAt: NOW })))).toContain(at(10));
    }
  });
  it('still enforces opening hours, closures, shifts and doctor requirement', () => {
    const over = { appointments: busy, ignoreOverlap: true };
    expect(evaluateSlot(base(over), at(7))).toBeNull();
    expect(starts(base({ ...over, closureDates: [DATE] }))).toEqual([]);
    expect(
      evaluateSlot(
        base({ ...over, useShifts: true, branchId: 'b1', shifts: [], timeOff: [] }),
        at(10),
      ),
    ).toBeNull();
    expect(
      evaluateSlot(base({ ...over, service: { ...base().service, requiresDoctor: true } }), at(10)),
    ).toBeNull();
  });
  it('an absent, false or undefined flag changes nothing', () => {
    const plain = computeAvailableSlots(base({ appointments: busy }));
    for (const ignoreOverlap of [false, undefined])
      expect(computeAvailableSlots(base({ appointments: busy, ignoreOverlap }))).toEqual(plain);
  });
});

describe('overlapConflictIds (S18-02a)', () => {
  const target = (o: Record<string, unknown> = {}) => ({
    startsAt: at(10),
    blockedUntil: at(11, 15),
    performerUserId: 'p1',
    resourceId: null,
    ...o,
  });
  const room = (capacity: number) => ({
    service: {
      durationMinutes: 60,
      cleanupMinutes: 15,
      requiresDoctor: false,
      resourceKind: 'room',
    },
    resources: [{ id: 'r1', kind: 'room', capacity }],
  });
  const onRoom = (id: string) =>
    appt(at(10), at(11, 15), { id, performerUserId: 'other', resourceId: 'r1' });
  it('returns the same-performer overlaps, sorted and unique', () => {
    const input = base({
      appointments: [appt(at(10), at(11), { id: 'b' }), appt(at(10, 30), at(12), { id: 'a1' })],
    });
    expect(overlapConflictIds(input, target())).toEqual(['a1', 'b']);
  });
  it.each([
    ['other performer', { performerUserId: 'p2' }, {}],
    ['cancelled', {}, { status: 'cancelled' }],
    ['adjacent', {}, { startsAt: at(11, 15), blockedUntil: at(12) }],
  ])('ignores %s', (_n, targetOver, apptOver) => {
    const input = base({ appointments: [appt(at(10), at(11, 15), apptOver)] });
    expect(overlapConflictIds(input, target(targetOver))).toEqual([]);
  });
  it('ignores the excluded appointment', () => {
    const input = base({ appointments: [appt(at(10), at(11, 15))], excludeAppointmentId: 'a1' });
    expect(overlapConflictIds(input, target())).toEqual([]);
  });
  it('reports resource conflicts only once capacity is reached (holds count)', () => {
    const t = target({ performerUserId: null, resourceId: 'r1' });
    expect(overlapConflictIds(base({ ...room(2), appointments: [onRoom('x')] }), t)).toEqual([]);
    expect(overlapConflictIds(base({ ...room(1), appointments: [onRoom('x')] }), t)).toEqual(['x']);
    const withHold = base({
      ...room(2),
      appointments: [onRoom('x')],
      holds: [hold(NOW + 10 * MIN, { performerUserId: 'h', resourceId: 'r1' })],
    });
    expect(overlapConflictIds(withHold, t)).toEqual(['x']);
  });
});

describe('isStartAllowed (S18-03a)', () => {
  const utc = (h: number, m: number) => Date.UTC(2026, 10, 16, h, m);
  it.each([5, 10, 15, 30, 60])('step %i allows 00:00 and 09:00', (step) => {
    expect(isStartAllowed('step', step, at(0, 0))).toBe(true);
    expect(isStartAllowed('step', step, at(9, 0))).toBe(true);
  });
  it.each([
    [15, 9, 15, true],
    [15, 9, 17, false],
    [60, 9, 30, false],
    [60, 10, 0, true],
    [30, 9, 30, true],
    [30, 9, 45, false],
    [10, 9, 15, false],
    [5, 9, 15, true],
    [15, 23, 45, true],
    [5, 23, 59, false],
  ])('step %i at %i:%i is %s', (step, h, m, expected) => {
    expect(isStartAllowed('step', step, at(h, m))).toBe(expected);
  });
  it.each([
    [9, 15],
    [9, 17],
    [9, 20],
    [23, 59],
  ])('exact allows %i:%i', (h, m) => {
    expect(isStartAllowed('exact', 60, at(h, m))).toBe(true);
  });
  it.each(['step', 'exact'] as const)('%s refuses starts that are not whole minutes', (mode) => {
    expect(isStartAllowed(mode, 15, at(9, 15) + 1)).toBe(false);
    expect(isStartAllowed(mode, 15, at(9, 15) + 30_000)).toBe(false);
    expect(isStartAllowed(mode, 15, at(9, 15) - 1)).toBe(false);
  });
  it('handles negative whole-minute instants', () => {
    expect(isStartAllowed('exact', 15, -60_000)).toBe(true);
    expect(isStartAllowed('step', 60, -60_000)).toBe(false);
  });
  it('uses local minutes of the given time zone', () => {
    const kathmandu = 'Asia/Kathmandu'; // UTC+05:45
    expect(isStartAllowed('step', 30, utc(3, 15), kathmandu)).toBe(true);
    expect(isStartAllowed('step', 30, utc(3, 30), kathmandu)).toBe(false);
    expect(isStartAllowed('step', 15, utc(3, 30), kathmandu)).toBe(true);
    expect(isStartAllowed('step', 30, utc(3, 0), kathmandu)).toBe(false);
    const newYork = 'America/New_York';
    expect(isStartAllowed('step', 60, Date.UTC(2026, 2, 8, 7, 0), newYork)).toBe(true);
    expect(isStartAllowed('step', 60, Date.UTC(2026, 2, 8, 7, 30), newYork)).toBe(false);
  });
  it.each(['step', 'exact'] as const)('%s throws on a non-finite start', (mode) => {
    expect(() => isStartAllowed(mode, 15, Number.NaN)).toThrow(RangeError);
    expect(() => isStartAllowed(mode, 15, Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
  it.each([0, -5, 7.5, Number.NaN])('step mode throws on slot step %s; exact does not', (step) => {
    expect(() => isStartAllowed('step', step, at(9, 0))).toThrow(RangeError);
    expect(isStartAllowed('exact', step, at(9, 0))).toBe(true);
  });
  it.each([
    [5, 'Asia/Ho_Chi_Minh'],
    [10, 'Asia/Ho_Chi_Minh'],
    [15, 'Asia/Ho_Chi_Minh'],
    [30, 'Asia/Ho_Chi_Minh'],
    [60, 'Asia/Ho_Chi_Minh'],
    [5, 'Asia/Kathmandu'],
    [10, 'Asia/Kathmandu'],
    [15, 'Asia/Kathmandu'],
    [30, 'Asia/Kathmandu'],
    [60, 'Asia/Kathmandu'],
  ])('every computed slot of step %i in %s is allowed in step mode', (step, timeZone) => {
    const slots = computeAvailableSlots(base({ slotStepMinutes: step, timeZone }));
    expect(slots.length).toBeGreaterThan(0);
    for (const slot of slots)
      expect(isStartAllowed('step', step, slot.startsAt, timeZone)).toBe(true);
  });
});
