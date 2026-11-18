import { describe, expect, it } from 'vitest';
import { buildPutBody, DEFAULT_RANGE, toDayDrafts, toOpeningHours } from '../lib/booking/hours';

describe('booking hours drafts', () => {
  it('represents an empty week as seven closed days', () => {
    expect(toDayDrafts([])).toEqual(Array.from({ length: 7 }, () => ({ open: false, ranges: [] })));
  });

  it('round trips two Monday ranges with Sunday closed', () => {
    const hours = [
      { weekday: 1, opensAt: '09:00', closesAt: '12:00' },
      { weekday: 1, opensAt: '13:00', closesAt: '20:00' },
    ];
    expect(toOpeningHours(toDayDrafts(hours))).toEqual(hours);
    expect(toDayDrafts(hours)[6]).toEqual({ open: false, ranges: [] });
  });

  it('sorts by weekday then opening time and omits closed days without mutating drafts', () => {
    const days = toDayDrafts([
      { weekday: 3, opensAt: '10:00', closesAt: '11:00' },
      { weekday: 1, opensAt: '13:00', closesAt: '20:00' },
      { weekday: 1, opensAt: '09:00', closesAt: '12:00' },
    ]);
    days[2]!.open = false;
    const before = structuredClone(days);
    expect(toOpeningHours(days)).toEqual([
      { weekday: 1, opensAt: '09:00', closesAt: '12:00' },
      { weekday: 1, opensAt: '13:00', closesAt: '20:00' },
    ]);
    expect(days).toEqual(before);
  });

  it('builds only the versioned PUT fields and uses the new-day default', () => {
    expect(DEFAULT_RANGE).toEqual({ opensAt: '08:00', closesAt: '20:00' });
    const days = toDayDrafts([]);
    days[0] = { open: true, ranges: [{ ...DEFAULT_RANGE }] };
    expect(
      buildPutBody(3, {
        days,
        minLeadMinutes: 60,
        maxAdvanceDays: 14,
        slotStepMinutes: 15,
        closures: [{ date: '2027-04-30', reason: 'Lễ' }],
      }),
    ).toEqual({
      version: 3,
      minLeadMinutes: 60,
      maxAdvanceDays: 14,
      slotStepMinutes: 15,
      openingHours: [{ weekday: 1, ...DEFAULT_RANGE }],
      closures: [{ date: '2027-04-30', reason: 'Lễ' }],
    });
  });
});
