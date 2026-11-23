import { describe, expect, it } from 'vitest';
import {
  finalInvariant,
  outsideShift,
  overlapPairs,
  type Booked,
  type Window,
} from './shift-invariants.js';

const t = (hhmm: string) => new Date(`2027-01-15T${hhmm}:00Z`);
const row = (id: string, from: string, to: string, over: Partial<Booked> = {}): Booked => ({
  id,
  performerId: 'p1',
  startsAt: t(from),
  blockedUntil: t(to),
  status: 'confirmed',
  ...over,
});
const shift = (from: string, to: string, userId = 'p1'): Window => ({
  userId,
  startsAt: t(from),
  endsAt: t(to),
});

describe('overlapPairs', () => {
  it('ignores adjacent appointments', () => {
    expect(overlapPairs([row('a', '08:00', '08:30'), row('b', '08:30', '09:00')])).toEqual([]);
  });
  it('reports a one-minute overlap', () => {
    expect(overlapPairs([row('a', '08:00', '08:31'), row('b', '08:30', '09:00')])).toEqual([
      ['a', 'b'],
    ]);
  });
  it('counts cleanup minutes through blockedUntil', () => {
    // 30 minute service plus 5 minutes cleanup ends at 08:35, so 08:30 collides.
    expect(overlapPairs([row('a', '08:00', '08:35'), row('b', '08:30', '09:05')])).toHaveLength(1);
  });
  it.each(['cancelled', 'rejected', 'no_show'])('ignores %s', (status) => {
    expect(
      overlapPairs([row('a', '08:00', '09:00', { status }), row('b', '08:30', '09:00')]),
    ).toEqual([]);
  });
  it('counts proposed, pending and live holds', () => {
    const rows = [
      row('a', '08:00', '09:00', { status: 'proposed' }),
      row('b', '08:30', '09:30', { status: 'hold' }),
    ];
    expect(overlapPairs(rows)).toEqual([['a', 'b']]);
  });
  it('does not pair another performer', () => {
    expect(
      overlapPairs([row('a', '08:00', '09:00'), row('b', '08:30', '09:30', { performerId: 'p2' })]),
    ).toEqual([]);
  });
});

describe('outsideShift', () => {
  const day = [shift('08:00', '12:00')];
  it('is false inside the shift', () => {
    expect(outsideShift(row('a', '09:00', '09:30'), day, [])).toBe(false);
  });
  it('is true when crossing the shift end', () => {
    expect(outsideShift(row('a', '11:45', '12:15'), day, [])).toBe(true);
  });
  it('is true inside approved time off', () => {
    expect(outsideShift(row('a', '09:00', '09:30'), day, [shift('09:15', '10:00')])).toBe(true);
  });
  it('is true without shift rows or with only another performer shift', () => {
    expect(outsideShift(row('a', '09:00', '09:30'), [], [])).toBe(true);
    expect(outsideShift(row('a', '09:00', '09:30'), [shift('08:00', '12:00', 'p2')], [])).toBe(
      true,
    );
  });
});

it('finalInvariant lists overlaps and out-of-shift live rows only', () => {
  const rows = [
    row('a', '08:00', '08:30'),
    row('b', '08:15', '08:45'),
    row('c', '13:00', '13:30'),
    row('d', '13:00', '13:30', { status: 'cancelled' }),
  ];
  expect(finalInvariant(rows, [shift('08:00', '12:00')], [])).toEqual({
    overlaps: [['a', 'b']],
    outside: ['c'],
  });
});
