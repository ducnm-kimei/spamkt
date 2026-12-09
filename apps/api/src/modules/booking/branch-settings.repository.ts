// S4-05d; erd.md §14 (branch_booking_settings, branch_opening_hours, branch_closures; GRANT
// columns of migration 0053). Inside the caller's withTenant (RLS). auto_approve is never named.
import { SHIFT_COVERAGE_WINDOW_DAYS, type ShiftCoverage } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';

export type Scalars = {
  minLeadMinutes: number;
  maxAdvanceDays: number;
  slotStepMinutes: number;
  useShifts: boolean;
};
export type Interval = { weekday: number; opensAt: string; closesAt: string };
export type Closure = { date: string; reason: string | null };
/** DB defaults of a branch without a settings row (version 0). */
export const DEFAULT_SCALARS: Scalars = {
  minLeadMinutes: 60,
  maxAdvanceDays: 14,
  slotStepMinutes: 15,
  useShifts: false,
};

const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;
const SETTINGS = sql`min_lead_minutes AS "minLeadMinutes", max_advance_days AS "maxAdvanceDays",
  slot_step_minutes AS "slotStepMinutes", use_shifts AS "useShifts", version`;

/** The settings row (undefined: none yet); `lock` takes FOR UPDATE for a write. */
export async function findSettings(tx: Tx, branchId: string, lock: boolean) {
  return (
    await rowsOf<Scalars & { version: number }>(
      tx,
      sql`SELECT ${SETTINGS} FROM branch_booking_settings WHERE branch_id = ${branchId}::uuid
        ${lock ? sql`FOR UPDATE` : sql``}`,
    )
  )[0];
}

/** undefined: the row exists already (a concurrent first write won). */
export async function insertSettings(tx: Tx, branchId: string, s: Scalars) {
  return (
    await rowsOf<Scalars & { version: number }>(
      tx,
      sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, min_lead_minutes,
        max_advance_days, slot_step_minutes, use_shifts)
        VALUES (current_setting('app.tenant_id')::uuid, ${branchId}::uuid, ${s.minLeadMinutes},
          ${s.maxAdvanceDays}, ${s.slotStepMinutes}, ${s.useShifts})
        ON CONFLICT (tenant_id, branch_id) DO NOTHING RETURNING ${SETTINGS}`,
    )
  )[0];
}

/** Writes the scalars and bumps the version of the row locked by the caller. */
export async function bumpSettings(tx: Tx, branchId: string, s: Scalars) {
  return (
    await rowsOf<Scalars & { version: number }>(
      tx,
      sql`UPDATE branch_booking_settings SET min_lead_minutes = ${s.minLeadMinutes},
        max_advance_days = ${s.maxAdvanceDays}, slot_step_minutes = ${s.slotStepMinutes},
        use_shifts = ${s.useShifts}, version = version + 1, updated_at = now()
        WHERE branch_id = ${branchId}::uuid
        RETURNING ${SETTINGS}`,
    )
  )[0]!;
}

/** Counts scheduled dates across the window; missing dates are limited to branch opening days. */
export async function shiftCoverage(tx: Tx, branchId: string, fromDate?: string) {
  const [coverage] = await rowsOf<Omit<ShiftCoverage, 'windowDays'>>(
    tx,
    sql`WITH window_start AS (
        SELECT COALESCE(${fromDate ?? null}::date, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS day
      ), performers AS (
        SELECT bp.tenant_id, bp.user_id
        FROM branch_performers bp
        JOIN users u ON u.tenant_id = bp.tenant_id AND u.id = bp.user_id
        WHERE bp.tenant_id = current_setting('app.tenant_id')::uuid
          AND bp.branch_id = ${branchId}::uuid AND bp.status = 'active' AND u.status = 'active'
          AND EXISTS (SELECT 1 FROM user_branch_roles r WHERE r.tenant_id = bp.tenant_id
            AND r.user_id = bp.user_id AND (r.branch_id = bp.branch_id OR r.branch_id IS NULL))
      ), window_days AS (
        SELECT w.day + n AS day
        FROM window_start w
        CROSS JOIN generate_series(0, ${SHIFT_COVERAGE_WINDOW_DAYS - 1}::int) AS days(n)
      ), open_days AS (
        SELECT d.day FROM window_days d
        WHERE EXISTS (SELECT 1 FROM branch_opening_hours h
          WHERE h.tenant_id = current_setting('app.tenant_id')::uuid
            AND h.branch_id = ${branchId}::uuid AND h.weekday = extract(isodow FROM d.day))
          AND NOT EXISTS (SELECT 1 FROM branch_closures c
            WHERE c.tenant_id = current_setting('app.tenant_id')::uuid
              AND c.branch_id = ${branchId}::uuid AND c.closed_on = d.day)
      ), scheduled AS (
        SELECT DISTINCT p.user_id, d.day AS work_date
        FROM window_days d CROSS JOIN performers p
        WHERE EXISTS (SELECT 1 FROM shifts s
          WHERE s.tenant_id = p.tenant_id AND s.user_id = p.user_id
            AND s.branch_id = ${branchId}::uuid AND s.work_date = d.day)
          OR (NOT EXISTS (SELECT 1 FROM shifts s
            WHERE s.tenant_id = p.tenant_id AND s.user_id = p.user_id AND s.work_date = d.day)
            AND EXISTS (SELECT 1 FROM staff_weekly_schedules w
              WHERE w.tenant_id = p.tenant_id AND w.branch_id = ${branchId}::uuid
                AND w.user_id = p.user_id AND w.weekday = extract(isodow FROM d.day)
                AND w.template_id IS NOT NULL))
      ), totals AS (
        SELECT count(*)::int AS active FROM performers
      ), missing_by_day AS (
        SELECT d.day, t.active - count(s.user_id)::int AS missing
        FROM open_days d CROSS JOIN totals t
        LEFT JOIN scheduled s ON s.work_date = d.day
        GROUP BY d.day, t.active
      )
      SELECT to_char(w.day, 'YYYY-MM-DD') AS "from", t.active AS "activePerformers",
        t.active - (SELECT count(DISTINCT user_id)::int FROM scheduled) AS "performersWithoutShift",
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('date', to_char(day, 'YYYY-MM-DD'),
          'missing', missing) ORDER BY day), '[]'::jsonb)
          FROM missing_by_day WHERE missing > 0) AS "uncoveredDays"
      FROM window_start w CROSS JOIN totals t`,
  );
  return { ...coverage, windowDays: SHIFT_COVERAGE_WINDOW_DAYS };
}

export const listHours = (tx: Tx, branchId: string) =>
  rowsOf<Interval>(
    tx,
    sql`SELECT weekday::int AS "weekday", to_char(opens_at, 'HH24:MI') AS "opensAt",
      to_char(closes_at, 'HH24:MI') AS "closesAt" FROM branch_opening_hours
      WHERE branch_id = ${branchId}::uuid ORDER BY weekday, opens_at`,
  );

export const listClosures = (tx: Tx, branchId: string) =>
  rowsOf<Closure>(
    tx,
    sql`SELECT to_char(closed_on, 'YYYY-MM-DD') AS "date", reason FROM branch_closures
      WHERE branch_id = ${branchId}::uuid ORDER BY closed_on`,
  );

/** Replaces the branch's opening hours (the overlap trigger needs the settings row first). */
export async function replaceHours(tx: Tx, branchId: string, hours: Interval[]) {
  await tx.execute(sql`DELETE FROM branch_opening_hours WHERE branch_id = ${branchId}::uuid`);
  for (const h of hours)
    await tx.execute(sql`INSERT INTO branch_opening_hours (tenant_id, branch_id, weekday,
      opens_at, closes_at) VALUES (current_setting('app.tenant_id')::uuid, ${branchId}::uuid,
      ${h.weekday}, ${h.opensAt}::time, ${h.closesAt}::time)`);
}

export async function applyClosures(
  tx: Tx,
  branchId: string,
  diff: { remove: string[]; add: Closure[]; reasons: Closure[] },
) {
  if (diff.remove.length > 0)
    await tx.execute(sql`DELETE FROM branch_closures WHERE branch_id = ${branchId}::uuid
      AND to_char(closed_on, 'YYYY-MM-DD') = ANY(${sql.param(diff.remove)}::text[])`);
  for (const c of diff.reasons)
    await tx.execute(sql`UPDATE branch_closures SET reason = ${c.reason}, updated_at = now()
      WHERE branch_id = ${branchId}::uuid AND closed_on = ${c.date}::date`);
  for (const c of diff.add)
    await tx.execute(sql`INSERT INTO branch_closures (id, tenant_id, branch_id, closed_on, reason)
      VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${branchId}::uuid,
        ${c.date}::date, ${c.reason})`);
}

/** The trigger of migration 0053: an overlapping range (23P01), also through a driver cause. */
export function isOverlap(error: unknown): boolean {
  let e: unknown = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth += 1) {
    const x = e as Record<string, unknown>;
    if (x.code === '23P01') return true;
    e = x.cause;
  }
  return false;
}
