import { describe, expect, it } from 'vitest';
import {
  canSubmit,
  currentStep,
  draftOf,
  initialBooking,
  reduce,
  type BookingAction,
  type BookingState,
} from '../lib/booking/state';

const B1 = 'b1';
const B2 = 'b2';
const S1 = 's1';
const START = '2026-12-10T07:30:00Z';
const HOLD = { startsAt: START, endsAt: '2026-12-10T08:30:00Z', expiresAt: '2026-12-10T07:15:00Z' };
const NOW = Date.parse('2026-12-10T07:00:00Z');

const run = (...actions: BookingAction[]): BookingState => actions.reduce(reduce, initialBooking);
const held = () =>
  run(
    { type: 'branch', id: B1 },
    { type: 'service', id: S1 },
    { type: 'date', date: '2026-12-10' },
    { type: 'time', startsAt: START },
    { type: 'held', hold: HOLD, key: 'k1' },
  );

describe('booking reducer', () => {
  it('keeps a prefilled service when the first branch arrives, clears it on a branch change', () => {
    const restored = run({ type: 'restore', draft: { serviceId: S1 } });
    expect(reduce(restored, { type: 'branch', id: B1 }).serviceId).toBe(S1);
    const changed = reduce(reduce(restored, { type: 'branch', id: B1 }), {
      type: 'branch',
      id: B2,
    });
    expect(changed.serviceId).toBeNull();
    expect(changed.branchId).toBe(B2);
  });
  it('restore derives the date and drops the time without a service', () => {
    const ok = run({ type: 'restore', draft: { branchId: B1, serviceId: S1, startsAt: START } });
    expect(ok.date).toBe('2026-12-10');
    expect(run({ type: 'restore', draft: { branchId: B1, startsAt: START } }).startsAt).toBeNull();
  });
  it('time clears hold and key', () => {
    const s = reduce(held(), { type: 'time', startsAt: '2026-12-10T08:00:00Z' });
    expect(s.hold).toBeNull();
    expect(s.key).toBeNull();
  });
  it('changing service or date clears the slot', () => {
    expect(reduce(held(), { type: 'service', id: 's2' }).startsAt).toBeNull();
    expect(reduce(held(), { type: 'date', date: '2026-12-11' }).hold).toBeNull();
  });
  it.each(['slotTaken', 'holdExpired'] as const)('%s clears the slot', (kind) => {
    const s = reduce(held(), { type: 'failed', kind });
    expect([s.startsAt, s.hold, s.key]).toEqual([null, null, null]);
    expect(s.notice).toBe(kind);
  });
  it('network keeps hold and key so a retry reuses the key; a new hold replaces it', () => {
    const s = reduce(held(), { type: 'failed', kind: 'network' });
    expect(s.hold).toEqual(HOLD);
    expect(s.key).toBe('k1');
    expect(reduce(s, { type: 'held', hold: HOLD, key: 'k2' }).key).toBe('k2');
  });
  it('notFound clears the selection, needLogin keeps it', () => {
    const gone = reduce(held(), { type: 'failed', kind: 'notFound' });
    expect([gone.branchId, gone.serviceId, gone.date, gone.startsAt, gone.hold]).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    const login = reduce(held(), { type: 'failed', kind: 'needLogin' });
    expect(login.serviceId).toBe(S1);
    expect(login.startsAt).toBe(START);
    expect(login.hold).toBeNull();
    expect(login.key).toBeNull();
  });
  it('submitted clears hold, key and note', () => {
    const s = reduce(reduce(held(), { type: 'note', note: 'hi' }), { type: 'submitted' });
    expect([s.done, s.hold, s.key, s.note]).toEqual([true, null, null, '']);
    expect(currentStep(s)).toBe('done');
  });
  it('steps follow the choice', () => {
    expect(currentStep(initialBooking)).toBe(1);
    expect(currentStep(run({ type: 'branch', id: B1 }, { type: 'service', id: S1 }))).toBe(2);
    expect(currentStep(held())).toBe(3);
  });
});

describe('draftOf and canSubmit', () => {
  it('keeps exactly the three choice keys', () => {
    const s = reduce(held(), { type: 'note', note: 'secret' });
    expect(Object.keys(draftOf(s)).sort()).toEqual(['branchId', 'serviceId', 'startsAt']);
    expect(draftOf(initialBooking)).toEqual({});
  });
  it('submits only with a live hold, a short note and room for another request', () => {
    expect(canSubmit(held(), NOW)).toBe(true);
    expect(canSubmit(held(), Date.parse(HOLD.expiresAt))).toBe(false);
    expect(canSubmit(reduce(held(), { type: 'note', note: 'a'.repeat(500) }), NOW)).toBe(true);
    expect(canSubmit(reduce(held(), { type: 'note', note: 'a'.repeat(501) }), NOW)).toBe(false);
    expect(canSubmit(reduce(held(), { type: 'failed', kind: 'tooManyPending' }), NOW)).toBe(false);
  });
});
