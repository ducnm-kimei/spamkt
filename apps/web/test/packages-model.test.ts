// S13-02a: pure helpers of the "Liệu trình" tab.
import { describe, expect, it } from 'vitest';
import { matchesFilter, packageDay, progressPercent } from '../lib/packages/model';

const STATUSES = ['active', 'near_empty', 'expired', 'completed', 'cancelled'] as const;

describe('matchesFilter', () => {
  it.each([
    ['active', { active: true, done: false, all: true }],
    ['near_empty', { active: true, done: false, all: true }],
    ['expired', { active: false, done: true, all: true }],
    ['completed', { active: false, done: true, all: true }],
    ['cancelled', { active: false, done: true, all: true }],
  ] as const)('%s', (displayStatus, expected) => {
    expect(STATUSES).toContain(displayStatus);
    expect(matchesFilter({ displayStatus }, 'active')).toBe(expected.active);
    expect(matchesFilter({ displayStatus }, 'done')).toBe(expected.done);
    expect(matchesFilter({ displayStatus }, 'all')).toBe(expected.all);
  });
});

describe('progressPercent', () => {
  it('is 0 without sessions, rounds, and clamps', () => {
    expect(progressPercent(0, 0)).toBe(0);
    expect(progressPercent(5, 6)).toBe(83);
    expect(progressPercent(7, 6)).toBe(100);
    expect(progressPercent(-1, 6)).toBe(0);
  });
});

describe('packageDay', () => {
  it('formats a calendar day without a time zone shift', () => {
    expect(packageDay('2027-03-31')).toBe('31/03/2027');
  });
});
