import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import { copyWeekBody, dayVersion, isMonday, validRepeatWeeks } from '../lib/shifts/grid';
import { overlapDatesOf, shiftWriteErrorKey } from '../lib/shifts/mutations';

const row = (userId: string, workDate: string, version: number) => ({ userId, workDate, version });
const problem = (status: number, code: string, details?: { dates: string[] }) =>
  new ApiError(
    status,
    {
      type: 'about:blank',
      title: 'x',
      status,
      code,
      instance: '/',
      requestId: 'r',
      ...(details ? { details } : {}),
    } as never,
    'r',
  );

describe('dayVersion', () => {
  it('is 0 without rows', () => expect(dayVersion([], 'a', '2026-11-23')).toBe(0));
  it('takes the max over the segment rows of that person and date', () => {
    expect(
      dayVersion([row('a', '2026-11-23', 3), row('a', '2026-11-23', 3)], 'a', '2026-11-23'),
    ).toBe(3);
    expect(
      dayVersion([row('a', '2026-11-23', 2), row('a', '2026-11-23', 3)], 'a', '2026-11-23'),
    ).toBe(3);
  });
  it('ignores other people and dates', () => {
    const rows = [row('b', '2026-11-23', 9), row('a', '2026-11-24', 8), row('a', '2026-11-23', 1)];
    expect(dayVersion(rows, 'a', '2026-11-23')).toBe(1);
  });
});

describe('copyWeekBody', () => {
  it('previous week: source is the Monday before, once', () => {
    expect(copyWeekBody('previous', '2026-11-23', 5, null)).toEqual({
      sourceWeekStart: '2026-11-16',
      repeatWeeks: 1,
    });
  });
  it('repeat: source is the displayed Monday; userId only when given', () => {
    expect(copyWeekBody('repeat', '2026-11-23', 12, 'u1')).toEqual({
      sourceWeekStart: '2026-11-23',
      repeatWeeks: 12,
      userId: 'u1',
    });
  });
});

describe('guards', () => {
  it('isMonday', () => {
    expect(isMonday('2026-11-23')).toBe(true);
    expect(isMonday('2026-11-24')).toBe(false);
    expect(isMonday('nope')).toBe(false);
  });
  it('validRepeatWeeks boundaries', () => {
    expect([0, 1, 12, 13, 1.5, Number.NaN].map(validRepeatWeeks)).toEqual([
      false,
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});

describe('shiftWriteErrorKey / overlapDatesOf', () => {
  it.each([
    [409, 'VERSION_CONFLICT', 'conflict'],
    [409, 'SHIFT_OVERLAP', 'overlap'],
    [422, 'PERFORMER_NOT_ELIGIBLE', 'notEligible'],
    [422, 'TEMPLATE_ARCHIVED', 'archived'],
    [403, 'PERMISSION_DENIED', 'forbidden'],
    [404, 'NOT_FOUND', 'gone'],
    [500, 'INTERNAL_ERROR', 'generic'],
  ])('%s %s → %s', (status, code, key) => {
    expect(shiftWriteErrorKey(problem(status, code))).toBe(key);
  });
  it('non-ApiError is generic', () => expect(shiftWriteErrorKey(new Error('x'))).toBe('generic'));
  it('returns the dates, or [] when absent', () => {
    expect(overlapDatesOf(problem(409, 'SHIFT_OVERLAP', { dates: ['2026-11-24'] }))).toEqual([
      '2026-11-24',
    ]);
    expect(overlapDatesOf(problem(409, 'SHIFT_OVERLAP'))).toEqual([]);
    expect(overlapDatesOf(new Error('x'))).toEqual([]);
  });
});
