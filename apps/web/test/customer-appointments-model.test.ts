import { describe, expect, it } from 'vitest';
import { upcomingOf } from '../lib/appointments/customer';

const now = Date.parse('2026-11-15T07:00:00Z');
const item = (id: string, start = 1, end = start + 1, status = 'confirmed') => ({
  id,
  startsAt: new Date(now + start * 3_600_000).toISOString(),
  endsAt: new Date(now + end * 3_600_000).toISOString(),
  status,
});

describe('upcomingOf', () => {
  it.each([
    { name: 'empty', items: [], ids: [] },
    { name: 'past and future', items: [item('past', -2, -1), item('next')], ids: ['next'] },
    { name: 'ongoing', items: [item('ongoing', -1, 1, 'in_progress')], ids: ['ongoing'] },
    {
      name: 'closed statuses',
      items: ['cancelled', 'rejected', 'completed', 'no_show'].map((status) =>
        item(status, 1, 2, status),
      ),
      ids: [],
    },
    {
      name: 'earliest three',
      items: [5, 4, 3, 2, 1].map((n) => item(String(n), n)),
      ids: ['1', '2', '3'],
    },
    { name: 'id tie break', items: [item('b'), item('a')], ids: ['a', 'b'] },
    { name: 'end boundary', items: [item('ended', -1, 0)], ids: [] },
    {
      name: 'all open statuses',
      items: ['pending', 'proposed', 'confirmed', 'checked_in', 'in_progress'].map((status, i) =>
        item(status, i),
      ),
      ids: ['pending', 'proposed', 'confirmed'],
    },
  ])('$name', ({ items, ids }) => {
    const original = structuredClone(items);
    expect(upcomingOf(Object.freeze(items), now).map(({ id }) => id)).toEqual(ids);
    expect(items).toEqual(original);
  });

  it('respects a custom maximum', () => {
    expect(upcomingOf([item('b', 2), item('a')], now, 1).map(({ id }) => id)).toEqual(['a']);
  });
});
