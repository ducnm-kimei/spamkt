// S28-06; owner decision 22/12/2026: an appointment is past due once its Vietnam day has ended.
import { describe, expect, it } from 'vitest';
import { isPastDue, pastDueCutoffMs } from './appointment-past-due.ts';

const ms = (iso: string): number => Date.parse(iso);

describe('pastDueCutoffMs', () => {
  it.each([
    ['22/12 00:00 VN', '2026-12-21T17:00:00.000Z', '2026-12-21T17:00:00.000Z'],
    ['22/12 23:59:59.999 VN', '2026-12-22T16:59:59.999Z', '2026-12-21T17:00:00.000Z'],
    ['23/12 00:00 VN', '2026-12-22T17:00:00.000Z', '2026-12-22T17:00:00.000Z'],
    ['UTC date differs from VN date', '2026-12-21T18:00:00.000Z', '2026-12-21T17:00:00.000Z'],
  ])('%s', (_, now, cutoff) => {
    expect(pastDueCutoffMs(ms(now))).toBe(ms(cutoff));
  });
});

describe('isPastDue', () => {
  // now = 22/12 10:00 VN, so the cutoff is 22/12 00:00 VN.
  const NOW = ms('2026-12-22T03:00:00.000Z');
  const CUTOFF = ms('2026-12-21T17:00:00.000Z');
  const OLD = ms('2026-12-20T03:00:00.000Z');
  const FUTURE = ms('2026-12-24T03:00:00.000Z');

  it.each([
    ['pending', CUTOFF - 1, true],
    ['confirmed', CUTOFF - 1, true],
    ['pending', CUTOFF, false],
    ['confirmed', CUTOFF, false],
    ['pending', NOW + 3_600_000, false],
    ['confirmed', NOW + 3_600_000, false],
    ['pending', FUTURE, false],
    ['confirmed', FUTURE, false],
  ])('%s starting at %d -> %s', (status, startsAtMs, expected) => {
    expect(isPastDue({ status, startsAtMs }, NOW)).toBe(expected);
  });

  it.each([
    ['old start, future proposed start', OLD, FUTURE, false],
    ['future start, old proposed start', FUTURE, OLD, true],
    ['no proposed start, old start', OLD, null, true],
    ['proposed start absent, old start', OLD, undefined, true],
  ])('proposed: %s', (_, startsAtMs, proposedStartsAtMs, expected) => {
    expect(isPastDue({ status: 'proposed', startsAtMs, proposedStartsAtMs }, NOW)).toBe(expected);
  });

  it.each(['pending', 'confirmed'])('%s ignores the proposed start', (status) => {
    expect(isPastDue({ status, startsAtMs: OLD, proposedStartsAtMs: FUTURE }, NOW)).toBe(true);
    expect(isPastDue({ status, startsAtMs: FUTURE, proposedStartsAtMs: OLD }, NOW)).toBe(false);
  });

  it.each([
    'checked_in',
    'in_progress',
    'completed',
    'cancelled',
    'rejected',
    'no_show',
    'constructor',
  ])('%s with an old start is never past due', (status) => {
    expect(isPastDue({ status, startsAtMs: OLD }, NOW)).toBe(false);
  });
});
