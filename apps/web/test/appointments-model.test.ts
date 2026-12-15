import { describe, expect, it } from 'vitest';
import {
  dayRange,
  groupByPerformer,
  overlappingIds,
  parseDate,
  parseTab,
  weekCells,
  weekRange,
} from '../lib/appointments/model';

describe('appointment query state', () => {
  it.each([
    ['cho-duyet', false, 'ngay'],
    ['cho-duyet', true, 'cho-duyet'],
    ['tuan', false, 'tuan'],
    ['other', true, 'ngay'],
  ])('parses tab %s with approval=%s', (raw, canApprove, expected) => {
    expect(parseTab(raw, canApprove)).toBe(expected);
  });

  it.each(['abc', '2026-02-30', undefined])('uses today for invalid date %s', (raw) => {
    expect(parseDate(raw, '2026-11-15')).toBe('2026-11-15');
  });

  it('accepts a real ISO day', () => {
    expect(parseDate('2026-11-09', '2026-11-15')).toBe('2026-11-09');
  });
});

describe('appointment ranges', () => {
  it('returns inclusive Vietnam calendar-day bounds as UTC instants', () => {
    expect(dayRange('2026-11-15')).toEqual({
      from: '2026-11-14T17:00:00.000Z',
      to: '2026-11-15T17:00:00.000Z',
    });
  });

  it('keeps a Sunday in its Monday-to-Sunday week', () => {
    expect(weekRange('2026-11-15')).toEqual({
      from: '2026-11-08T17:00:00.000Z',
      to: '2026-11-15T17:00:00.000Z',
    });
  });
});

describe('appointment grouping', () => {
  const item = (
    id: string,
    performerUserId: string | null,
    performerName: string | null,
    startsAt: string,
  ) => ({
    id,
    performerUserId,
    performerName,
    startsAt,
  });

  it('groups by performer id, preserves duplicate names, and sorts appointments by time', () => {
    const columns = groupByPerformer([
      item('late', 'one', 'Lan', '2026-11-15T04:00:00Z'),
      item('other', 'two', 'Lan', '2026-11-15T03:00:00Z'),
      item('early', 'one', 'Lan', '2026-11-15T02:00:00Z'),
    ]);
    expect(columns.map(({ id, name, items }) => [id, name, items.map(({ id }) => id)])).toEqual([
      ['one', 'Lan', ['early', 'late']],
      ['two', 'Lan', ['other']],
    ]);
  });

  it('returns no columns when empty and creates an unassigned column', () => {
    expect(groupByPerformer([])).toEqual([]);
    expect(groupByPerformer([item('pending', null, null, '2026-11-15T03:00:00Z')])).toEqual([
      { id: null, name: 'Chưa gán', items: [item('pending', null, null, '2026-11-15T03:00:00Z')] },
    ]);
  });

  it('shows only three appointments in each week cell', () => {
    const cells = weekCells([
      item('1', null, null, '2026-11-15T02:00:00Z'),
      item('2', null, null, '2026-11-15T03:00:00Z'),
      item('3', null, null, '2026-11-15T04:00:00Z'),
      item('4', null, null, '2026-11-15T05:00:00Z'),
      item('5', null, null, '2026-11-15T06:00:00Z'),
    ]);
    expect(cells.get('2026-11-15')).toMatchObject({
      items: [{ id: '1' }, { id: '2' }, { id: '3' }],
      more: 2,
    });
  });
});

describe('overlappingIds', () => {
  const at = (
    id: string,
    performerUserId: string | null,
    start: string,
    end: string,
    status = 'confirmed',
  ) => ({
    id,
    performerUserId,
    status: status as 'confirmed',
    startsAt: `2026-11-15T${start}:00Z`,
    blockedUntil: `2026-11-15T${end}:00Z`,
  });

  it('returns both ids when two appointments of one performer overlap', () => {
    expect(
      overlappingIds([at('a', 'p', '02:00', '03:00'), at('b', 'p', '02:30', '03:30')]),
    ).toEqual(new Set(['a', 'b']));
  });

  it('handles unsorted input and marks only the overlapping ones', () => {
    const ids = overlappingIds([
      at('late', 'p', '08:00', '09:00'),
      at('b', 'p', '02:30', '03:30'),
      at('a', 'p', '02:00', '03:00'),
    ]);
    expect(ids).toEqual(new Set(['a', 'b']));
  });

  it.each([
    ['adjacent windows', [at('a', 'p', '02:00', '03:00'), at('b', 'p', '03:00', '04:00')]],
    ['different performers', [at('a', 'p', '02:00', '03:00'), at('b', 'q', '02:30', '03:30')]],
    ['cancelled', [at('a', 'p', '02:00', '03:00'), at('b', 'p', '02:30', '03:30', 'cancelled')]],
    ['rejected', [at('a', 'p', '02:00', '03:00'), at('b', 'p', '02:30', '03:30', 'rejected')]],
    ['proposed', [at('a', 'p', '02:00', '03:00'), at('b', 'p', '02:30', '03:30', 'proposed')]],
    ['no performer', [at('a', null, '02:00', '03:00'), at('b', null, '02:30', '03:30')]],
    ['empty input', []],
  ])('returns nothing for %s', (_name, items) => {
    expect(overlappingIds(items).size).toBe(0);
  });
});
