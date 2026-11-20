// S5-04b: callers filter dates, branches and permissions before aggregating.
import { APPOINTMENT_STATUSES, type AppointmentStatus } from './appointment-status.ts';

export interface ReportAppointment {
  id: string;
  status: AppointmentStatus;
  performerUserId: string | null;
  customerId: string | null;
  checkedInAt: number | null;
  completedAt: number | null;
}
export interface ReportShift {
  userId: string;
  startMs: number;
  endMs: number;
}
export interface StaffActivity {
  userId: string;
  byStatus: Record<AppointmentStatus, number>;
  customerCount: number;
  workedMinutes: number;
  scheduledMinutes: number;
  noShowRate: number | null;
}

interface StaffTotals {
  byStatus: Record<AppointmentStatus, number>;
  customers: Set<string>;
  workedMs: number;
  scheduledMs: number;
}

export function summarizeStaffActivity({
  appointments,
  shifts,
}: {
  appointments: readonly ReportAppointment[];
  shifts: readonly ReportShift[];
}): { rows: StaffActivity[]; unassignedCount: number } {
  const staff = new Map<string, StaffTotals>();
  const getStaff = (userId: string) => {
    let totals = staff.get(userId);
    if (!totals) {
      totals = {
        byStatus: Object.fromEntries(APPOINTMENT_STATUSES.map((s) => [s, 0])) as Record<
          AppointmentStatus,
          number
        >,
        customers: new Set<string>(),
        workedMs: 0,
        scheduledMs: 0,
      };
      staff.set(userId, totals);
    }
    return totals;
  };
  let unassignedCount = 0;
  for (const appointment of appointments) {
    if (appointment.performerUserId === null) {
      unassignedCount++;
      continue;
    }
    const totals = getStaff(appointment.performerUserId);
    totals.byStatus[appointment.status]++;
    if (appointment.status !== 'completed') continue;
    if (appointment.customerId !== null) totals.customers.add(appointment.customerId);
    const { checkedInAt, completedAt } = appointment;
    if (checkedInAt !== null && completedAt !== null && completedAt >= checkedInAt) {
      totals.workedMs += completedAt - checkedInAt;
    }
  }
  for (const shift of shifts) {
    const totals = getStaff(shift.userId);
    if (shift.endMs > shift.startMs) totals.scheduledMs += shift.endMs - shift.startMs;
  }
  const rows = [...staff.keys()].sort().map((userId): StaffActivity => {
    const totals = staff.get(userId)!;
    const sample = totals.byStatus.completed + totals.byStatus.no_show;
    return {
      userId,
      byStatus: totals.byStatus,
      customerCount: totals.customers.size,
      workedMinutes: Math.round(totals.workedMs / 60_000),
      scheduledMinutes: Math.round(totals.scheduledMs / 60_000),
      noShowRate: sample === 0 ? null : totals.byStatus.no_show / sample,
    };
  });
  return { rows, unassignedCount };
}
