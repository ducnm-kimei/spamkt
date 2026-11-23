import { describe, expect, it } from 'vitest';
import { checkMove, canMove, movePatch } from '../lib/shifts/move';
import type { GridAppointment, ShiftSegment, TimeOffItem } from '../lib/shifts/grid';

const DATE = '2026-11-16';
const AN = 'an';
const BINH = 'binh';
const at = (h: number, m = 0) =>
  `${DATE}T${String(h - 7).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;
const shift = (userId: string, from: number, to: number): ShiftSegment => ({
  userId,
  workDate: DATE,
  startsAt: at(from),
  endsAt: at(to),
});
const appt = (
  id: string,
  userId: string | null,
  h: number,
  m: number,
  mins: number,
  status = 'confirmed',
) =>
  ({
    id,
    performerUserId: userId,
    status,
    startsAt: at(h, m),
    endsAt: new Date(new Date(at(h, m)).valueOf() + mins * 60_000).toISOString(),
    version: 4,
  }) as GridAppointment & { version: number };
const mine = appt('a1', AN, 9, 0, 60);
const shifts = [shift(AN, 8, 17), shift(BINH, 8, 12)];
const off = (status: TimeOffItem['status']): TimeOffItem => ({
  userId: BINH,
  startsAt: at(8),
  endsAt: at(12),
  allDay: false,
  status,
});
const check = (
  target: { userId: string; startMin: number },
  extra: { timeOff?: TimeOffItem[]; appts?: GridAppointment[] } = {},
  moving: GridAppointment = mine,
) =>
  checkMove(
    moving,
    { ...target, date: DATE },
    { shifts, timeOff: extra.timeOff ?? [], appts: extra.appts ?? [moving] },
  );

describe('checkMove', () => {
  it('refuses a drop into an off-shift row', () => {
    expect(check({ userId: BINH, startMin: 13 * 60 })).toEqual({ ok: false, reason: 'off_shift' });
  });
  it('refuses a drop onto approved time off', () => {
    expect(check({ userId: BINH, startMin: 9 * 60 }, { timeOff: [off('approved')] })).toEqual({
      ok: false,
      reason: 'time_off',
    });
  });
  it('accepts pending time off client-side (the server stays the authority)', () => {
    expect(check({ userId: BINH, startMin: 9 * 60 }, { timeOff: [off('pending')] })).toEqual({
      ok: true,
    });
  });
  it('refuses an overlap with another confirmed appointment', () => {
    const other = appt('a2', BINH, 9, 30, 60);
    expect(check({ userId: BINH, startMin: 9 * 60 }, { appts: [mine, other] })).toEqual({
      ok: false,
      reason: 'overlap',
    });
  });
  it('accepts an overlap with a cancelled appointment', () => {
    const other = appt('a2', BINH, 9, 30, 60, 'cancelled');
    expect(check({ userId: BINH, startMin: 9 * 60 }, { appts: [mine, other] })).toEqual({
      ok: true,
    });
  });
  it('refuses an appointment that ends after the shift end', () => {
    expect(check({ userId: BINH, startMin: 11 * 60 + 30 })).toEqual({
      ok: false,
      reason: 'off_shift',
    });
  });
  it('is a no-op for the same person and start', () => {
    expect(check({ userId: AN, startMin: 9 * 60 })).toEqual({ ok: false, reason: 'noop' });
  });
});

describe('canMove', () => {
  const scope = { all: true, branchIds: [], assigned: false, own: false };
  const approver = { permissions: { 'appointment.approve': scope } };
  it('needs a movable status and appointment.approve', () => {
    expect(canMove(approver, appt('x', AN, 9, 0, 30, 'completed'))).toBe(false);
    expect(canMove({ permissions: {} }, mine)).toBe(false);
    expect(canMove(approver, mine)).toBe(true);
    expect(canMove(approver, appt('x', AN, 9, 0, 30, 'pending'))).toBe(true);
  });
});

describe('movePatch', () => {
  it('sends only version, startsAt and performerUserId', () => {
    expect(movePatch(mine, { userId: BINH, date: DATE, startMin: 10 * 60 + 30 })).toEqual({
      version: 4,
      startsAt: '2026-11-16T03:30:00.000Z',
      performerUserId: BINH,
    });
  });
});
