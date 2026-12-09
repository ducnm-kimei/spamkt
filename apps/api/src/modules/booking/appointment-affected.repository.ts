import {
  findAffectedAppointments,
  localDatesCovering,
  localDayUtcRange,
  type AffectedAppointmentItem,
  type ShiftSegment,
  type TimeOffWindow,
  type WeeklyScheduleSegment,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

type Appointment = Omit<
  AffectedAppointmentItem,
  'appointmentId' | 'reason' | 'startsAt' | 'blockedUntil'
> & {
  id: string;
  startsAt: number;
  blockedUntil: number;
};

export async function loadAffected(
  tx: Tx,
  {
    scopeWhere,
    branchId,
    fromMs,
    toMs,
  }: { scopeWhere: SQL; branchId?: string; fromMs: number; toMs: number },
) {
  if (fromMs >= toMs) return [];
  const { rows: appointments } = await tx.execute<Appointment>(sql`
    SELECT a.id::text, a.branch_id::text AS "branchId", a.status,
      a.performer_user_id::text AS "performerUserId",
      extract(epoch FROM a.starts_at)::double precision * 1000 AS "startsAt",
      extract(epoch FROM a.blocked_until)::double precision * 1000 AS "blockedUntil"
    FROM appointments a
    JOIN branch_booking_settings s ON s.tenant_id = a.tenant_id AND s.branch_id = a.branch_id AND s.use_shifts
    JOIN branches b ON b.tenant_id = a.tenant_id AND b.id = a.branch_id AND b.status = 'active'
    WHERE ${scopeWhere} AND a.status IN ('pending', 'confirmed', 'checked_in')
      AND a.performer_user_id IS NOT NULL
      AND a.starts_at < ${new Date(toMs).toISOString()}::timestamptz
      AND a.blocked_until > ${new Date(fromMs).toISOString()}::timestamptz
      ${branchId === undefined ? sql.empty() : sql`AND a.branch_id = ${branchId}::uuid`}
    ORDER BY a.starts_at, a.id`);
  if (!appointments.length) return [];

  const byBranch = new Map<string, Appointment[]>();
  const users = new Set<string>();
  let minStart = Infinity;
  let maxEnd = -Infinity;
  for (const appointment of appointments) {
    const group = byBranch.get(appointment.branchId) ?? [];
    group.push(appointment);
    byBranch.set(appointment.branchId, group);
    users.add(appointment.performerUserId);
    minStart = Math.min(minStart, appointment.startsAt);
    maxEnd = Math.max(maxEnd, appointment.blockedUntil);
  }
  const dates = localDatesCovering(minStart, maxEnd);
  // Day exceptions replace weekly hours even when they do not overlap an appointment.
  const [dayStart] = localDayUtcRange(dates[0]!);
  const [, dayEnd] = localDayUtcRange(dates.at(-1)!);
  const overlap = sql`user_id = ANY(${sql.param([...users])}::uuid[])
    AND starts_at < ${new Date(dayEnd).toISOString()}::timestamptz
    AND ends_at > ${new Date(dayStart).toISOString()}::timestamptz`;
  const windowColumns = sql`user_id::text AS "userId",
    extract(epoch FROM starts_at)::double precision * 1000 AS "startMs",
    extract(epoch FROM ends_at)::double precision * 1000 AS "endMs"`;
  const { rows: shifts } = await tx.execute<ShiftSegment & Record<string, unknown>>(sql`
    SELECT branch_id::text AS "branchId", ${windowColumns}
    FROM shifts WHERE ${overlap}`);
  const { rows: timeOff } = await tx.execute<TimeOffWindow & Record<string, unknown>>(sql`
    SELECT status, ${windowColumns} FROM time_off_requests WHERE status = 'approved' AND ${overlap}`);
  const { rows: weekly } = await tx.execute<WeeklyScheduleSegment & Record<string, unknown>>(sql`
    SELECT w.user_id::text AS "userId", w.branch_id::text AS "branchId", w.weekday::int AS "weekday",
      to_char(g.starts_local, 'HH24:MI') AS "startsLocal", to_char(g.ends_local, 'HH24:MI') AS "endsLocal"
    FROM staff_weekly_schedules w
    JOIN shift_template_segments g ON g.tenant_id = w.tenant_id AND g.template_id = w.template_id
      AND g.branch_id = w.branch_id
    WHERE w.branch_id = ANY(${sql.param([...byBranch.keys()])}::uuid[])
      AND w.user_id = ANY(${sql.param([...users])}::uuid[])
    ORDER BY w.branch_id, w.user_id, w.weekday, g.starts_local`);

  const reasons = new Map<string, AffectedAppointmentItem['reason']>();
  for (const [branchId, group] of byBranch) {
    for (const { appointmentId, reason } of findAffectedAppointments({
      useShifts: true,
      branchId,
      shifts,
      timeOff,
      weekly,
      dates,
      timeZone: 'Asia/Ho_Chi_Minh',
      appointments: group,
    })) {
      reasons.set(appointmentId, reason);
    }
  }
  // Filtering the SQL-ordered candidates preserves the start time and id tie-break.
  return appointments.flatMap(({ id, ...appointment }) => {
    const reason = reasons.get(id);
    return reason ? [{ ...appointment, appointmentId: id, reason }] : [];
  });
}
