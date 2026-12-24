// S4-04a; brief §8; US-BKG-04/14; Q-37 (a), Q-43: appointment status table, tested pair by pair.
import { describe, expect, it } from 'vitest';
import {
  APPOINTMENT_AUTO_NO_SHOW_REASON_CODE,
  APPOINTMENT_EXPIRED_REASON_CODE,
  APPOINTMENT_STATUSES,
  canTransition,
  isOccupyingStatus,
  isSystemPastDueTransition,
  isTerminalStatus,
  nextStatuses,
  OCCUPYING_STATUSES,
  PROPOSAL_EXPIRED_REASON_CODE,
  SYSTEM_PAST_DUE_TRANSITIONS,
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

// S28-06, owner decision 22/12/2026: hand-written rows of the system-only past-due edges.
const PAST_DUE_ROWS = [
  ['pending', 'cancelled', 'appointment_expired'],
  ['proposed', 'cancelled', 'proposal_expired'],
  ['confirmed', 'no_show', 'appointment_auto_no_show'],
] as const;

const PAST_DUE_CODES = [
  'appointment_expired',
  'proposal_expired',
  'appointment_auto_no_show',
  undefined,
] as const;

const PAST_DUE_CASES = PAIRS.flatMap(([from, to]) =>
  PAST_DUE_CODES.map((code) => [from, to, code] as const),
);

describe('SYSTEM_PAST_DUE_TRANSITIONS', () => {
  it('is exactly the three rows of the owner decision', () => {
    expect(SYSTEM_PAST_DUE_TRANSITIONS).toEqual({
      pending: { to: 'cancelled', reasonCode: 'appointment_expired' },
      proposed: { to: 'cancelled', reasonCode: 'proposal_expired' },
      confirmed: { to: 'no_show', reasonCode: 'appointment_auto_no_show' },
    });
    expect(APPOINTMENT_EXPIRED_REASON_CODE).toBe('appointment_expired');
    expect(APPOINTMENT_AUTO_NO_SHOW_REASON_CODE).toBe('appointment_auto_no_show');
  });
  it.each(PAST_DUE_CASES)('%s -> %s with %s', (from, to, code) => {
    const expected = PAST_DUE_ROWS.some(([f, t, c]) => f === from && t === to && c === code);
    expect(isSystemPastDueTransition(from, to, code)).toBe(expected);
  });
  it.each(['constructor', 'toString', '__proto__', '', 'x'])(
    'unknown from %j is false and does not throw',
    (from) => {
      expect(isSystemPastDueTransition(from, 'cancelled', 'appointment_expired')).toBe(false);
      expect(isSystemPastDueTransition(from, 'cancelled', undefined)).toBe(false);
    },
  );
  it('does not add a manual edge', () => {
    expect(canTransition('pending', 'cancelled')).toBe(false);
  });
});
