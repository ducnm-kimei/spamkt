import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

export type OwnShiftRow = { branchId: string; startMs: number; endMs: number };
export type OwnWeeklyRow = {
  branchId: string;
  weekday: number;
  startsLocal: string;
  endsLocal: string;
};
export type OwnTimeOffRow = {
  id: string;
  branchId: string;
  startsAt: Date | string;
  endsAt: Date | string;
  allDay: boolean;
  status: 'pending' | 'approved' | 'rejected';
  version: number;
};

export async function ownShifts(tx: Tx, userId: string, from: string, to: string) {
  return (
    await tx.execute<OwnShiftRow>(sql`
      SELECT branch_id::text AS "branchId",
        extract(epoch FROM starts_at)::double precision * 1000 AS "startMs",
        extract(epoch FROM ends_at)::double precision * 1000 AS "endMs"
      FROM shifts
      WHERE user_id = ${userId}::uuid AND work_date BETWEEN ${from}::date AND ${to}::date
      ORDER BY work_date, starts_at, id`)
  ).rows;
}

export async function ownWeekly(tx: Tx, userId: string) {
  return (
    await tx.execute<OwnWeeklyRow>(sql`
      SELECT w.branch_id::text AS "branchId", w.weekday::int AS "weekday",
        to_char(g.starts_local, 'HH24:MI') AS "startsLocal",
        to_char(g.ends_local, 'HH24:MI') AS "endsLocal"
      FROM staff_weekly_schedules w
      JOIN shift_template_segments g
        ON g.tenant_id = w.tenant_id AND g.template_id = w.template_id
        AND g.branch_id = w.branch_id
      WHERE w.user_id = ${userId}::uuid
      ORDER BY w.branch_id, w.weekday, g.starts_local`)
  ).rows;
}

export async function ownTimeOff(tx: Tx, userId: string, from: Date, to: Date) {
  return (
    await tx.execute<OwnTimeOffRow>(sql`
      SELECT id::text, branch_id::text AS "branchId", starts_at AS "startsAt",
        ends_at AS "endsAt", all_day AS "allDay", status, version
      FROM time_off_requests
      WHERE user_id = ${userId}::uuid
        AND status IN ('pending', 'approved', 'rejected')
        AND starts_at < ${to} AND ends_at > ${from}
      ORDER BY starts_at, id`)
  ).rows;
}
