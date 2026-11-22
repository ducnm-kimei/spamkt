import { describe, expect, it } from 'vitest';
import type { Hours } from '../lib/booking/hours';
import { buildUseShiftsBody, coverageGaps } from '../lib/shift/use-shifts';

const hours: Hours = {
  branchId: 'b1',
  version: 0,
  minLeadMinutes: 60,
  maxAdvanceDays: 14,
  slotStepMinutes: 15,
  useShifts: false,
  openingHours: [{ weekday: 1, opensAt: '08:00', closesAt: '20:00' }],
  closures: [],
};

describe('buildUseShiftsBody', () => {
  it('keeps every field and the version, without branchId', () => {
    const body = buildUseShiftsBody(hours, true);
    expect(body).toEqual({
      version: 0,
      minLeadMinutes: 60,
      maxAdvanceDays: 14,
      slotStepMinutes: 15,
      openingHours: hours.openingHours,
      closures: [],
      useShifts: true,
    });
    expect('branchId' in body).toBe(false);
  });
});

describe('coverageGaps', () => {
  const day = (date: string) => ({ date, missing: 1 });
  it.each([
    [0, [], { people: 0, days: 0 }],
    [2, [], { people: 2, days: 0 }],
    [0, [day('2026-11-23')], { people: 0, days: 1 }],
    [1, [day('2026-11-23'), day('2026-11-24')], { people: 1, days: 2 }],
  ])('%s people, %j days', (people, uncoveredDays, expected) => {
    expect(coverageGaps({ performersWithoutShift: people, uncoveredDays })).toEqual(expected);
  });
});
