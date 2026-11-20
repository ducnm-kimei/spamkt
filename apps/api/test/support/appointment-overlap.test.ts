import { expect, it } from 'vitest';
import { findOverlaps, planOperations, type OverlapRow } from './appointment-overlap.js';

function row(
  id: string,
  start: string,
  block: string,
  fields: Partial<OverlapRow> = {},
): OverlapRow {
  return {
    id,
    performerId: 'performer',
    resourceId: null,
    startsAt: new Date(`2026-11-20T${start}:00Z`),
    blockedUntil: new Date(`2026-11-20T${block}:00Z`),
    status: 'confirmed',
    ...fields,
  };
}

const a = row('a', '10:00', '10:30');
it.each([
  { name: 'touching intervals', rows: [a, row('b', '10:30', '11:00')], pairs: [] },
  { name: 'same performer (unsorted)', rows: [row('b', '10:15', '10:45'), a], pairs: [['a', 'b']] },
  {
    name: 'different performers and rooms',
    rows: [
      { ...a, resourceId: 'r1' },
      row('b', '10:00', '10:30', { performerId: 'p2', resourceId: 'r2' }),
    ],
    pairs: [],
  },
  {
    name: 'same room, different performers',
    rows: [
      { ...a, resourceId: 'r1' },
      row('b', '10:15', '10:45', { performerId: 'p2', resourceId: 'r1' }),
    ],
    pairs: [['a', 'b']],
  },
  {
    name: 'cleanup time',
    rows: [row('a', '10:00', '10:45'), row('b', '10:35', '11:00')],
    pairs: [['a', 'b']],
  },
  {
    name: 'both allocations shared',
    rows: [{ ...a, resourceId: 'r1' }, row('b', '10:15', '10:45', { resourceId: 'r1' })],
    pairs: [['a', 'b']],
  },
  {
    name: 'unassigned performer and room',
    rows: [{ ...a, performerId: null }, row('b', '10:15', '10:45', { performerId: null })],
    pairs: [],
  },
  { name: 'empty rows', rows: [], pairs: [] },
])('finds the expected overlap pairs for $name', ({ rows, pairs }) => {
  expect(findOverlaps(rows)).toEqual(pairs);
});

it.each(['proposed', 'cancelled', 'rejected', 'no_show', 'completed'] as const)(
  'ignores %s rows',
  (status) => {
    expect(findOverlaps([a, row('b', '10:15', '10:45', { status })])).toEqual([]);
  },
);

it.each(['pending', 'confirmed', 'checked_in', 'in_progress'] as const)(
  'counts allocated %s rows',
  (status) => {
    expect(findOverlaps([a, row('b', '10:15', '10:45', { status })])).toEqual([['a', 'b']]);
  },
);

it.each([42, 43])('plans 200 repeatable, in-range operations for seed %i', (seed) => {
  const plan = planOperations(seed, 200, 8);
  expect(plan).toHaveLength(200);
  expect(planOperations(seed, 200, 8)).toEqual(plan);
  expect(planOperations(seed + 1, 200, 8)).not.toEqual(plan);
  expect(plan.every(({ slot }) => Number.isInteger(slot) && slot >= 0 && slot < 8)).toBe(true);
  expect(new Set(plan.map(({ kind }) => kind))).toEqual(
    new Set(['create', 'confirm', 'propose', 'cancel', 'patch', 'hold']),
  );
});
