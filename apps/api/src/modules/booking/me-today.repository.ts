import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

type Frame = { branchId: string; startsAt: Date | string; endsAt: Date | string };
type Shift = Frame & { workDate: string };
type TimeOff = Frame & { status: 'approved' | 'pending' };
type AppointmentExtra = {
  id: string;
  performerAckAt: Date | string | null;
  resourceName: string | null;
};

export async function todayOf(tx: Tx) {
  return (
    await tx.execute<{ today: string }>(sql`SELECT
      (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today`)
  ).rows[0]!.today;
}

export async function appointmentExtras(tx: Tx, ids: string[]) {
  if (!ids.length) return [];
  return (
    await tx.execute<AppointmentExtra>(sql`SELECT a.id::text,
      a.performer_ack_at AS "performerAckAt", r.name AS "resourceName"
      FROM appointments a LEFT JOIN resources r ON r.tenant_id=a.tenant_id AND r.id=a.resource_id
      WHERE a.id = ANY(${sql.param(ids)}::uuid[])`)
  ).rows;
}

export async function shiftsOf(tx: Tx, userId: string, today: string, tomorrow: string) {
  return (
    await tx.execute<Shift>(sql`SELECT branch_id::text AS "branchId",
      work_date::text AS "workDate", starts_at AS "startsAt", ends_at AS "endsAt"
      FROM shifts WHERE user_id=${userId}::uuid
        AND work_date BETWEEN ${today}::date AND ${tomorrow}::date
      ORDER BY starts_at, id`)
  ).rows;
}

export async function timeOffOf(tx: Tx, userId: string, from: Date, to: Date) {
  return (
    await tx.execute<TimeOff>(sql`SELECT branch_id::text AS "branchId",
      starts_at AS "startsAt", ends_at AS "endsAt", status
      FROM time_off_requests WHERE user_id=${userId}::uuid AND status IN ('approved','pending')
        AND starts_at < ${to} AND ends_at > ${from} ORDER BY starts_at, id`)
  ).rows;
}

export async function hasWeeklyToday(tx: Tx, userId: string, today: string): Promise<boolean> {
  return (
    await tx.execute<{ enabled: boolean }>(sql`SELECT EXISTS (
      SELECT 1 FROM staff_weekly_schedules w JOIN branch_performers p
        ON p.tenant_id=w.tenant_id AND p.branch_id=w.branch_id AND p.user_id=w.user_id
      JOIN branch_booking_settings s ON s.tenant_id=p.tenant_id AND s.branch_id=p.branch_id
      WHERE w.tenant_id=current_setting('app.tenant_id')::uuid AND w.user_id=${userId}::uuid
        AND w.template_id IS NOT NULL AND w.weekday=extract(isodow FROM ${today}::date)
        AND p.status='active' AND s.use_shifts
    ) AS enabled`)
  ).rows[0]!.enabled;
}

export async function usesShifts(tx: Tx, userId: string) {
  return (
    await tx.execute<{ enabled: boolean }>(sql`SELECT EXISTS (
      SELECT 1 FROM branch_performers p JOIN branch_booking_settings s
        ON s.tenant_id=p.tenant_id AND s.branch_id=p.branch_id
      WHERE p.user_id=${userId}::uuid AND p.status='active' AND s.use_shifts
    ) AS enabled`)
  ).rows[0]!.enabled;
}
