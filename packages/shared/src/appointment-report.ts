// S5-11a: appointment report contracts. Numbers only: no customer name, phone, note or skin/health
// data; staff and branch names are internal data. Days are Vietnam calendar days.
import { z } from 'zod';
import { APPOINTMENT_STATUSES } from './appointment-status.ts';

export const APPOINTMENT_REPORT_DEFAULT_DAYS = 7;
export const APPOINTMENT_REPORT_MAX_DAYS = 92;
export const APPOINTMENT_REPORT_MAX_ROWS = 200; // rows of byBranch, of byPerformer
export const APPOINTMENT_REPORT_TIME_ZONE = 'Asia/Ho_Chi_Minh';

const isoDate = z.iso.date();
// A requested day before 2000 or after 2100 is refused, so neither the database nor the day range
// math ever sees an out-of-range date.
const requestDate = isoDate.refine((day) => day >= '2000-01-01' && day <= '2100-01-01');

/** GET /reports/appointments query, without `branchIds` (parseBranchFilter checks that key). */
export const appointmentReportQuerySchema = z.strictObject({
  from: requestDate.optional(),
  to: requestDate.optional(),
  performerUserId: z.uuid().optional(),
});
export type AppointmentReportQuery = z.infer<typeof appointmentReportQuerySchema>;

const count = z.int().min(0);

const byStatusSchema = z.strictObject(
  Object.fromEntries(APPOINTMENT_STATUSES.map((status) => [status, count])) as Record<
    (typeof APPOINTMENT_STATUSES)[number],
    typeof count
  >,
);

/** One group's numbers; an appointment belongs to the range by `starts_at`, a shift by work_date. */
export const appointmentMetricsSchema = z.strictObject({
  /** Appointments per status; every status is present (0 when none). */
  byStatus: byStatusSchema,
  /** Distinct customers of `completed` appointments. */
  customerCount: count,
  /** Minutes from check-in to completion of `completed` appointments (both moments needed). */
  workedMinutes: count,
  /** Minutes of the scheduled shifts. */
  scheduledMinutes: count,
  /** no_show / (completed + no_show); null when both are 0. */
  noShowRate: z.number().min(0).max(1).nullable(),
});
export type AppointmentMetrics = z.infer<typeof appointmentMetricsSchema>;

export const appointmentReportSchema = z.strictObject({
  from: isoDate,
  to: isoDate,
  timeZone: z.literal(APPOINTMENT_REPORT_TIME_ZONE),
  /** All appointments in scope, assigned to a performer or not. */
  totals: z.strictObject({
    ...appointmentMetricsSchema.shape,
    /** Appointments without a performer (counted in totals and by branch, not by performer). */
    unassignedCount: count,
  }),
  byBranch: z
    .array(
      z.strictObject({
        branchId: z.uuid(),
        branchName: z.string(),
        ...appointmentMetricsSchema.shape,
      }),
    )
    .max(APPOINTMENT_REPORT_MAX_ROWS),
  /** All appointments in scope per source; every source is present (0 when none). */
  bySource: z.strictObject({
    booking_link: count,
    staff: count,
    customer_app: count,
    walk_in: count,
  }),
  byPerformer: z
    .array(
      z.strictObject({
        userId: z.uuid(),
        name: z.string().nullable(),
        ...appointmentMetricsSchema.shape,
      }),
    )
    .max(APPOINTMENT_REPORT_MAX_ROWS),
});
export type AppointmentReport = z.infer<typeof appointmentReportSchema>;
