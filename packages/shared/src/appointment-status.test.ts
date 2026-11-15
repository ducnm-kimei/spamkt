// S4-04a; brief §8; US-BKG-04/14; Q-37 (a), Q-43: appointment status table, tested pair by pair.
import { describe, expect, it } from 'vitest';
import {
  APPOINTMENT_STATUSES,
  canTransition,
  isOccupyingStatus,
  isTerminalStatus,
  nextStatuses,
  OCCUPYING_STATUSES,
  PROPOSAL_EXPIRED_REASON_CODE,
} from './appointment-status.ts';

// Hand-written from brief §8 (not imported from the code under test).
const EXPECTED_EDGES = new Set([
  'pending→confirmed',
  'pending→proposed',
  'pending→rejected',
  'proposed→confirmed',
  'proposed→cancelled',
  'confirmed→checked_in',
  'confirmed→cancelled',
  'confirmed→no_show',
  'checked_in→in_progress',
  'in_progress→completed',
]);

const STATUSES = [
  'pending',
  'proposed',
  'confirmed',
  'rejected',
  'checked_in',
  'in_progress',
  'completed',
  'cancelled',
  'no_show',
] as const;

const PAIRS = STATUSES.flatMap((from) => STATUSES.map((to) => [from, to] as const));

describe('APPOINTMENT_STATUSES', () => {
  it('matches the API schema strings and order', () => {
    expect([...APPOINTMENT_STATUSES]).toEqual([...STATUSES]);
    expect(APPOINTMENT_STATUSES).toHaveLength(9);
  });
});

describe('canTransition', () => {
  it('has the number of edges the test table has', () => {
    // Brief §8 lists 10 edges (the prompt said 9; its own list counts 10), incl. proposed -> cancelled.
    expect(EXPECTED_EDGES.size).toBe(10);
    expect(PAIRS.filter(([f, t]) => canTransition(f, t)).length).toBe(10);
  });
  it.each(PAIRS)('%s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(EXPECTED_EDGES.has(`${from}→${to}`));
  });
  it.each(['completed', 'cancelled', 'rejected', 'no_show'] as const)(
    '%s is terminal with no outgoing edge',
    (status) => {
      expect(isTerminalStatus(status)).toBe(true);
      expect(nextStatuses(status)).toEqual([]);
      for (const to of STATUSES) expect(canTransition(status, to)).toBe(false);
    },
  );
  it('proposed -> cancelled exists with the proposal_expired reason code', () => {
    expect(canTransition('proposed', 'cancelled')).toBe(true);
    expect(PROPOSAL_EXPIRED_REASON_CODE).toBe('proposal_expired');
  });
  it.each([
    ['x', 'confirmed'],
    ['pending', 'x'],
    ['', 'pending'],
    ['pending', ''],
    ['', ''],
  ])('unknown code %j -> %j is false and does not throw', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
  });
});

describe('nextStatuses', () => {
  it.each(STATUSES)('%s matches the table in a stable order', (from) => {
    const expected = STATUSES.filter((to) => EXPECTED_EDGES.has(`${from}→${to}`));
    expect([...nextStatuses(from)].sort()).toEqual([...expected].sort());
    expect(nextStatuses(from)).toEqual(nextStatuses(from));
  });
  it('is empty for unknown codes', () => {
    expect(nextStatuses('x')).toEqual([]);
  });
});

describe('OCCUPYING_STATUSES', () => {
  it('is pending, confirmed, checked_in, in_progress; proposed does not occupy', () => {
    expect([...OCCUPYING_STATUSES].sort()).toEqual(
      ['pending', 'confirmed', 'checked_in', 'in_progress'].sort(),
    );
    for (const s of STATUSES) {
      expect(isOccupyingStatus(s)).toBe(
        ['pending', 'confirmed', 'checked_in', 'in_progress'].includes(s),
      );
    }
    expect(isOccupyingStatus('proposed')).toBe(false);
    expect(isOccupyingStatus('x')).toBe(false);
  });
});
