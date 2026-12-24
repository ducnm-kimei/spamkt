// S30-01c, S30-02a: the walk-in body. The server owns the start time, the status and the source: a
// client that sends one of them is refused, not ignored. The overlap override and its reason code
// travel together or not at all.
import { expect, it } from 'vitest';
import { walkInSchema } from '../../src/modules/booking/appointment-write-dto.js';

const id = (n: number) => `0198f000-0000-7000-8000-00000000000${n}`;
const minimal = { customerId: id(1), branchId: id(2), serviceId: id(3), finish: 'start' };

it('accepts a minimal body and leaves the optional choices to the server', () => {
  expect(walkInSchema.parse(minimal)).toEqual(minimal);
});

it('accepts every optional field', () => {
  const full = {
    ...minimal,
    performerUserId: id(4),
    resourceId: id(5),
    customerPackageItemId: id(6),
    internalNote: 'Note',
    finish: 'complete',
  };
  expect(walkInSchema.parse(full)).toEqual(full);
});

it('accepts the overlap override with its reason code', () => {
  const flagged = { ...minimal, overrideOverlap: true, overrideReasonCode: 'customer_request' };
  expect(walkInSchema.parse(flagged)).toEqual(flagged);
});

it('normalises upper-case ids', () => {
  const lower = 'abcdef00-0000-7000-8000-00000000000a';
  const ids = {
    customerId: lower,
    branchId: lower,
    serviceId: lower,
    performerUserId: lower,
    resourceId: lower,
    customerPackageItemId: lower,
  };
  const upper = Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, v.toUpperCase()]));
  expect(walkInSchema.parse({ ...upper, finish: 'start' })).toEqual({ ...ids, finish: 'start' });
});

it.each<[string, Record<string, unknown>]>([
  ['a missing finish', { finish: undefined }],
  ['another finish', { finish: 'cancel' }],
  ['startsAt', { startsAt: '2026-12-24T05:00:00.000Z' }],
  ['status', { status: 'completed' }],
  ['source', { source: 'staff' }],
  ['overrideOverlap', { overrideOverlap: true }],
  ['a reason code without the flag', { overrideReasonCode: 'customer_request' }],
  ['a false flag', { overrideOverlap: false, overrideReasonCode: 'customer_request' }],
  ['an unknown reason code', { overrideOverlap: true, overrideReasonCode: 'nope' }],
  ['a malformed package line', { customerPackageItemId: 'line' }],
  ['a long note', { internalNote: 'x'.repeat(1001) }],
])('refuses %s', (_name, over) => {
  expect(walkInSchema.safeParse({ ...minimal, ...over }).success).toBe(false);
});
