import { describe, expect, it } from 'vitest';
import { APPOINTMENT_STATUSES } from './appointment-status.ts';
import { localDateTimeToUtcMs } from './booking-time.ts';
import * as policy from './appointment-reminder-plan.ts';

const MIN = 60_000;
const at = (date: string, h: number, m = 0): number => localDateTimeToUtcMs(date, h * 60 + m);
const NOW = at('2026-11-16', 0);
const base = { enabled: true, status: 'confirmed' as const, now: NOW };
const plan = (kind: policy.ReminderKind, appointmentStartsAt: number, now = NOW) =>
  policy.planReminder({ ...base, kind, appointmentStartsAt, now });
const sent = (dueAt: number) => ({ action: 'send', dueAt });

describe('planReminder', () => {
  it('exports the reminder policy constants', () => {
    expect(policy.REMINDER_KINDS).toEqual(['reminder_24h', 'reminder_2h']);
    expect(policy.REMINDER_LEAD_MS).toEqual({ reminder_24h: 1440 * MIN, reminder_2h: 120 * MIN });
    expect(policy.REMINDER_WINDOW_START_MIN).toBe(420);
    expect(policy.REMINDER_WINDOW_END_MIN).toBe(1260);
    expect(policy.REMINDER_MIN_REMAINING_MS).toBe(30 * MIN);
  });
  it.each([
    ['reminder_24h', at('2026-11-18', 10), at('2026-11-17', 10)],
    ['reminder_24h', at('2026-11-18', 6), at('2026-11-17', 7)],
    ['reminder_24h', at('2026-11-18', 22), at('2026-11-18', 7)],
    ['reminder_24h', at('2026-11-18', 21), at('2026-11-18', 7)],
    ['reminder_2h', at('2026-11-18', 9), at('2026-11-18', 7)],
    ['reminder_2h', at('2026-11-18', 8, 59), at('2026-11-18', 7)],
    ['reminder_2h', at('2026-11-18', 22, 59), at('2026-11-18', 20, 59)],
    ['reminder_2h', at('2026-11-18', 8), at('2026-11-18', 7)],
    ['reminder_2h', at('2026-11-18', 7, 30), at('2026-11-18', 7)],
  ] as const)('plans %s for %i', (kind, start, dueAt) => {
    expect(plan(kind, start)).toEqual(sent(dueAt));
  });
  it.each([
    [7, 20],
    [23, 0],
  ])('rejects deferral too close to or after start (%i:%i)', (h, m) => {
    expect(plan('reminder_2h', at('2026-11-18', h, m))).toEqual({
      action: 'skip',
      reasonCode: 'too_late',
    });
  });
  it.each([
    ['reminder_24h', 20],
    ['reminder_2h', 1],
  ] as const)('rejects past raw %s', (kind, h) => {
    expect(plan(kind, at('2026-11-16', h))).toEqual({ action: 'skip', reasonCode: 'due_passed' });
  });
  it.each(policy.REMINDER_KINDS)('allows raw equal to now for %s', (kind) => {
    const now = at('2026-11-17', 10);
    expect(plan(kind, now + policy.REMINDER_LEAD_MS[kind], now)).toEqual(sent(now));
  });
  it('checks disabled before status and past due time', () => {
    const input = { ...base, kind: 'reminder_2h' as const, appointmentStartsAt: NOW };
    expect(policy.planReminder({ ...input, enabled: false, status: 'pending' })).toEqual({
      action: 'skip',
      reasonCode: 'kind_disabled',
    });
  });
  it.each(APPOINTMENT_STATUSES.filter((s) => s !== 'confirmed'))(
    'rejects %s before past due',
    (status) => {
      const input = { ...base, kind: 'reminder_2h' as const, appointmentStartsAt: NOW, status };
      expect(policy.planReminder(input)).toEqual({ action: 'skip', reasonCode: 'not_confirmed' });
    },
  );
  it.each(['2026-12-01', '2027-01-01'])('defers across a calendar boundary to %s', (date) => {
    expect(plan('reminder_24h', at(date, 22))).toEqual(sent(at(date, 7)));
    expect(plan('reminder_24h', at(date, 22))).toEqual(plan('reminder_24h', at(date, 22)));
  });
  it.each([
    ['2027-03-14', 23],
    ['2027-11-07', 21],
  ] as const)('defers to local 07:00 across the DST change on %s', (date, hour) => {
    const timeZone = 'America/New_York';
    const appointmentStartsAt = localDateTimeToUtcMs(date, hour * 60, timeZone);
    const result = policy.planReminder({
      ...base,
      kind: 'reminder_24h',
      appointmentStartsAt,
      timeZone,
    });
    expect(result).toEqual(sent(localDateTimeToUtcMs(date, 420, timeZone)));
  });
});

describe('decideReminderSend', () => {
  it.each([
    [10, 0, 60, 1, 'wait'],
    [10, 0, 60, 0, 'send'],
    [10, 0, 29, 0, { skip: 'too_late' }],
    [10, 0, 30, 0, 'send'],
    [21, 0, 120, 0, { skip: 'outside_window' }],
    [20, 59, 120, 0, 'send'],
    [6, 59, 120, 0, { skip: 'outside_window' }],
    [7, 0, 120, 0, 'send'],
    [21, 0, 29, 0, { skip: 'too_late' }],
    [21, 0, 29, 1, 'wait'],
    [10, 0, -1, 0, { skip: 'too_late' }],
  ] as const)('at %i:%i with %i minutes left and due offset %i', (h, m, left, offset, result) => {
    const now = at('2026-11-18', h, m);
    const input = { now, dueAt: now + offset, appointmentStartsAt: now + left * MIN };
    expect(policy.decideReminderSend(input)).toEqual(result);
  });
  it('uses the supplied zone when scanning overdue reminders', () => {
    const timeZone = 'America/New_York';
    const now = localDateTimeToUtcMs('2026-11-18', 420, timeZone);
    const input = { now, dueAt: now - MIN, appointmentStartsAt: now + 60 * MIN, timeZone };
    expect(policy.decideReminderSend(input)).toBe('send');
  });
});
