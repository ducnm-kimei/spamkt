import type { AppointmentStatus } from '@spamkt/shared';
import { vnDate, vnTime, dayLabel } from '../booking/time';

export type AppointmentBucket = 'upcoming' | 'history';
export type AppointmentTone = 'soon' | 'ok' | 'done' | 'warn';

/** A status this build does not know (a newer API) shows as upcoming, never hidden. */
export function appointmentBucket(status: string): AppointmentBucket {
  switch (status as AppointmentStatus) {
    case 'completed':
    case 'rejected':
    case 'cancelled':
    case 'no_show':
      return 'history';
    default:
      return 'upcoming';
  }
}

export function appointmentStatusView(status: string): {
  labelKey: `appointments.status.${AppointmentStatus | 'unknown'}`;
  tone: AppointmentTone;
} {
  switch (status as AppointmentStatus) {
    case 'confirmed':
      return { labelKey: 'appointments.status.confirmed', tone: 'ok' };
    case 'completed':
      return { labelKey: 'appointments.status.completed', tone: 'done' };
    case 'rejected':
    case 'cancelled':
    case 'no_show':
      return { labelKey: `appointments.status.${status as 'rejected'}`, tone: 'warn' };
    case 'pending':
    case 'proposed':
    case 'checked_in':
    case 'in_progress':
      return { labelKey: `appointments.status.${status as 'pending'}`, tone: 'soon' };
    default:
      return { labelKey: 'appointments.status.unknown', tone: 'soon' };
  }
}

export function whenOf(iso: string): {
  date: string;
  time: string;
  weekday: string;
  day: string;
  month: string;
} {
  const date = vnDate(iso);
  return { date, time: vnTime(iso), ...dayLabel(date) };
}
