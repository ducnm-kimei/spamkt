import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import { draftError, shiftBranches, shiftErrorKey, toBody } from '../lib/shift/templates';

const branches = [
  { id: 'a', name: 'A' },
  { id: 'b', name: 'B' },
];
const seg = (startsLocal: string, endsLocal: string) => ({ startsLocal, endsLocal });
const me = (scope?: { all: boolean; branchIds: string[] }) =>
  ({
    branches,
    permissions: scope ? { 'shift.manage': { assigned: false, own: false, ...scope } } : {},
  }) as never;
const err = (status: number, code: string) => new ApiError(status, { code } as never, 'req');

describe('shiftBranches', () => {
  it('filters by scope', () => {
    expect(shiftBranches(me({ all: true, branchIds: [] }))).toHaveLength(2);
    expect(shiftBranches(me({ all: false, branchIds: ['b'] })).map((b) => b.id)).toEqual(['b']);
    expect(shiftBranches(me())).toEqual([]);
    expect(shiftBranches(me({ all: false, branchIds: [] }))).toEqual([]);
  });
});
describe('toBody', () => {
  it('trims the name, keeps order, passes version and status', () => {
    const draft = { name: '  Sáng ', segments: [seg('13:00', '17:00'), seg('18:00', '20:00')] };
    expect(toBody(draft)).toEqual({ name: 'Sáng', segments: draft.segments });
    expect(toBody(draft, 3, 'archived')).toMatchObject({ version: 3, status: 'archived' });
  });
});
describe('draftError', () => {
  const ok = [seg('08:00', '12:00')];
  it.each([
    ['empty name', { name: '', segments: ok }, 'name'],
    ['61 chars', { name: 'a'.repeat(61), segments: ok }, 'name'],
    ['no segments', { name: 'x', segments: [] }, 'segments'],
    ['7 segments', { name: 'x', segments: Array(7).fill(seg('08:00', '09:00')) }, 'segments'],
    ['not 5-min', { name: 'x', segments: [seg('08:03', '09:00')] }, 'segments'],
    ['start>=end', { name: 'x', segments: [seg('10:00', '10:00')] }, 'segments'],
    [
      'overlap',
      { name: 'x', segments: [seg('08:00', '12:00'), seg('11:00', '13:00')] },
      'segments',
    ],
  ])('rejects %s', (_, draft, key) => {
    expect(draftError(draft)).toBe(key);
  });
  it('accepts 6 segments and a 60 char name', () => {
    const segments = ['06', '08', '10', '12', '14', '16'].map((h) => seg(`${h}:00`, `${h}:30`));
    expect(draftError({ name: 'a'.repeat(60), segments })).toBeNull();
  });
});
describe('shiftErrorKey', () => {
  it.each([
    [err(409, 'VERSION_CONFLICT'), 'conflict'],
    [err(409, 'TEMPLATE_NAME_TAKEN'), 'nameTaken'],
    [err(422, 'TEMPLATE_ARCHIVED'), 'archived'],
    [err(403, 'FORBIDDEN'), 'forbidden'],
    [err(404, 'NOT_FOUND'), 'gone'],
    [err(400, 'BAD'), 'invalid'],
    [err(500, 'X'), 'generic'],
    [new Error('x'), 'generic'],
  ])('maps %#', (error, key) => {
    expect(shiftErrorKey(error)).toBe(key);
  });
});
