import { z } from 'zod';
import type { AppointmentStatus } from './appointment-status.ts';
import { localDayUtcRange } from './booking-time.ts';

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((date) => {
    try {
      localDayUtcRange(date);
      return true;
    } catch {
      return false;
    }
  });

export const affectedAppointmentsQuerySchema = z
  .strictObject({
    branchId: z.string().optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .refine(({ from, to }) => {
    if (from === undefined || to === undefined) return true;
    const span = Date.parse(to) - Date.parse(from);
    return span >= 0 && span <= 30 * 86_400_000;
  });

export const AFFECTED_REASONS = ['off_shift', 'time_off'] as const;
export const AFFECTED_LIMIT = 200;
export const AFFECTED_DEFAULT_DAYS = 14;

export interface AffectedAppointmentItem {
  appointmentId: string;
  branchId: string;
  performerUserId: string;
  status: AppointmentStatus;
  startsAt: string;
  blockedUntil: string;
  reason: (typeof AFFECTED_REASONS)[number];
}

export interface AffectedAppointmentsResponse {
  items: AffectedAppointmentItem[];
  count: number;
  truncated: boolean;
}
