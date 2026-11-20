// S5-04b; Q-47: pure reminder timing; callers supply the clock and handle delivery.
import type { AppointmentStatus } from './appointment-status.ts';
import { localDateTimeToUtcMs, utcMsToLocal } from './booking-time.ts';

export const REMINDER_KINDS = ['reminder_24h', 'reminder_2h'] as const;
export type ReminderKind = (typeof REMINDER_KINDS)[number];
export const REMINDER_LEAD_MS = {
  reminder_24h: 24 * 60 * 60_000,
  reminder_2h: 2 * 60 * 60_000,
} as const;
export const REMINDER_WINDOW_START_MIN = 420;
export const REMINDER_WINDOW_END_MIN = 1260;
export const REMINDER_MIN_REMAINING_MS = 30 * 60_000;
export type ReminderSkipReason =
  'kind_disabled' | 'not_confirmed' | 'due_passed' | 'too_late' | 'outside_window';

interface ReminderTiming {
  appointmentStartsAt: number;
  now: number;
  timeZone?: string;
}
interface ReminderInput extends ReminderTiming {
  kind: ReminderKind;
  enabled: boolean;
  status: AppointmentStatus;
}
type ReminderPlan =
  { action: 'send'; dueAt: number } | { action: 'skip'; reasonCode: ReminderSkipReason };
const inWindow = (minutes: number): boolean =>
  minutes >= REMINDER_WINDOW_START_MIN && minutes < REMINDER_WINDOW_END_MIN;

/** Past raw due times are skipped for both kinds, even if deferral would land in the future. */
export function planReminder(input: ReminderInput): ReminderPlan {
  const { kind, enabled, status, appointmentStartsAt, now, timeZone } = input;
  if (!enabled) return { action: 'skip', reasonCode: 'kind_disabled' };
  if (status !== 'confirmed') return { action: 'skip', reasonCode: 'not_confirmed' };
  const raw = appointmentStartsAt - REMINDER_LEAD_MS[kind];
  if (raw < now) return { action: 'skip', reasonCode: 'due_passed' };
  const local = utcMsToLocal(raw, timeZone);
  let dueAt = raw;
  if (!inWindow(local.minutes)) {
    let date = local.date;
    if (local.minutes >= REMINDER_WINDOW_END_MIN) {
      const [year, month, day] = date.split('-').map(Number) as [number, number, number];
      date = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
    }
    dueAt = localDateTimeToUtcMs(date, REMINDER_WINDOW_START_MIN, timeZone);
  }
  if (appointmentStartsAt - dueAt < REMINDER_MIN_REMAINING_MS) {
    return { action: 'skip', reasonCode: 'too_late' };
  }
  return { action: 'send', dueAt };
}

/** Recheck the actual scan time: late or out-of-window reminders must not be sent. */
export function decideReminderSend(
  input: ReminderTiming & { dueAt: number },
): 'wait' | 'send' | { skip: ReminderSkipReason } {
  const { dueAt, appointmentStartsAt, now, timeZone } = input;
  if (now < dueAt) return 'wait';
  if (appointmentStartsAt - now < REMINDER_MIN_REMAINING_MS) return { skip: 'too_late' };
  if (!inWindow(utcMsToLocal(now, timeZone).minutes)) return { skip: 'outside_window' };
  return 'send';
}
