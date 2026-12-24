// S16-06: person key is users; lock users, then branch_performers (decision 40).
import {
  localDatesCovering,
  type AffectedAppointmentInput,
  type PlannedShift,
  type ShiftSegment,
  type TimeOffWindow,
  type WeeklyScheduleSegment,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { findTemplate } from './shift-template.repository.js';

const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;
export type ShiftRow = {
  id: string;
  branchId: string;
  userId: string;
  templateId: string | null;
  workDate: string;
  startsAt: string;
  endsAt: string;
  version: number;
};
export type NewShift = PlannedShift & { templateId: string | null; version: number; id?: string };

/** Callers sort userIds; lock every branch row, not just the destination branch. */
export async function lockStaff(tx: Tx, userIds: readonly string[]) {
  await tx.execute(sql`
    SELECT id FROM users WHERE id = ANY(${sql.param(userIds)}::uuid[])
    ORDER BY id FOR NO KEY UPDATE`);
  await tx.execute(sql`
  SELECT branch_id FROM branch_performers WHERE user_id = ANY(${sql.param(userIds)}::uuid[])
  ORDER BY user_id, branch_id FOR NO KEY UPDATE`);
}

export async function eligibleStaff(tx: Tx, branchId: string, userIds?: readonly string[]) {
  const rows = await rowsOf<{ userId: string }>(
    tx,
    sql`
    SELECT u.id::text AS "userId" FROM users u WHERE u.status = 'active'
      AND EXISTS (SELECT 1 FROM user_branch_roles r WHERE r.tenant_id = u.tenant_id
        AND r.user_id = u.id AND (r.branch_id = ${branchId}::uuid OR r.branch_id IS NULL))
      ${userIds === undefined ? sql`` : sql`AND u.id = ANY(${sql.param(userIds)}::uuid[])`}
    ORDER BY u.id LIMIT 201`,
  );
  return rows.map((r) => r.userId);
}

export type RosterPerformer = {
  userId: string;
  displayName: string;
  isDoctor: boolean;
  isPerformer: boolean;
};
/** `scheduled` is internal (has a shift in range); the service strips it before responding. */
export type RosterRow = RosterPerformer & { scheduled: boolean };

/**
 * Names for the schedule grid: eligible staff plus anyone with a shift in the listed range
 * (e.g. a user disabled after being scheduled). Never phone/email/role.
 */
export const rosterStaff = (
  tx: Tx,
  branchId: string,
  from: string,
  to: string,
  onlyUserId?: string,
) =>
  rowsOf<RosterRow>(
    tx,
    sql`SELECT * FROM (SELECT u.id::text AS "userId", u.full_name AS "displayName",
      COALESCE(p.is_doctor, false) AS "isDoctor",
      COALESCE(p.status = 'active' AND u.status = 'active', false) AS "isPerformer",
      EXISTS (SELECT 1 FROM shifts s WHERE s.tenant_id = u.tenant_id AND s.user_id = u.id
        AND s.branch_id = ${branchId}::uuid AND s.work_date BETWEEN ${from}::date AND ${to}::date) AS scheduled
    FROM users u
    LEFT JOIN branch_performers p ON p.tenant_id = u.tenant_id AND p.user_id = u.id
      AND p.branch_id = ${branchId}::uuid
    WHERE (
      (u.status = 'active'
        AND EXISTS (SELECT 1 FROM user_branch_roles r WHERE r.tenant_id = u.tenant_id
          AND r.user_id = u.id AND (r.branch_id = ${branchId}::uuid OR r.branch_id IS NULL)))
      OR EXISTS (SELECT 1 FROM shifts s WHERE s.tenant_id = u.tenant_id AND s.user_id = u.id
        AND s.branch_id = ${branchId}::uuid AND s.work_date BETWEEN ${from}::date AND ${to}::date)
    )
      ${onlyUserId === undefined ? sql`` : sql`AND u.id = ${onlyUserId}::uuid`}
    ORDER BY scheduled DESC, u.full_name, u.id LIMIT 201) r ORDER BY "displayName", "userId"`,
  );

export const listShifts = (
  tx: Tx,
  branchId: string,
  from: string,
  to: string,
  onlyUserId?: string,
) =>
  rowsOf<ShiftRow>(
    tx,
    sql`SELECT id::text, branch_id::text AS "branchId", user_id::text AS "userId",
    template_id::text AS "templateId", work_date::text AS "workDate",
    to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "startsAt",
    to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "endsAt", version
    FROM shifts WHERE branch_id = ${branchId}::uuid AND work_date BETWEEN ${from}::date AND ${to}::date
      ${onlyUserId === undefined ? sql`` : sql`AND user_id = ${onlyUserId}::uuid`}
    ORDER BY user_id, work_date, starts_at, id`,
  );

export async function activeTemplateIds(tx: Tx, branchId: string, templateIds: readonly string[]) {
  if (templateIds.length === 0) return new Set<string>();
  const rows = await rowsOf<{ id: string }>(
    tx,
    sql`SELECT id::text FROM shift_templates WHERE branch_id = ${branchId}::uuid
      AND id = ANY(${sql.param(templateIds)}::uuid[]) AND status = 'active'`,
  );
  return new Set(rows.map((r) => r.id));
}

export const dayVersion = async (tx: Tx, branchId: string, userId: string, workDate: string) =>
  (
    await rowsOf<{ version: number }>(
      tx,
      sql`SELECT coalesce(max(version), 0)::int AS version FROM shifts
    WHERE branch_id = ${branchId}::uuid AND user_id = ${userId}::uuid AND work_date = ${workDate}::date`,
    )
  )[0]!.version;

/** Highest version of each (user, date) cell, keyed `userId|workDate`; absent cells have none. */
export async function shiftVersions(
  tx: Tx,
  branchId: string,
  userIds: readonly string[],
  dates: readonly string[],
) {
  const rows = await rowsOf<{ userId: string; workDate: string; version: number }>(
    tx,
    sql`SELECT user_id::text AS "userId", work_date::text AS "workDate", max(version)::int AS version
    FROM shifts WHERE branch_id = ${branchId}::uuid AND user_id = ANY(${sql.param(userIds)}::uuid[])
      AND work_date = ANY(${sql.param(dates)}::date[]) GROUP BY user_id, work_date`,
  );
  return new Map(rows.map((r) => [`${r.userId}|${r.workDate}`, r.version]));
}

/** Delete every shift of the selected cells; returns the removed rows. */
export const deleteCells = (
  tx: Tx,
  branchId: string,
  userIds: readonly string[],
  dates: readonly string[],
) =>
  rowsOf<{ userId: string; workDate: string }>(
    tx,
    sql`DELETE FROM shifts WHERE branch_id = ${branchId}::uuid
      AND user_id = ANY(${sql.param(userIds)}::uuid[]) AND work_date = ANY(${sql.param(dates)}::date[])
    RETURNING user_id::text AS "userId", work_date::text AS "workDate"`,
  );

/** Occupied dates in ANY branch of this tenant, read only after all performer locks. */
export const existingDates = (tx: Tx, userIds: readonly string[], dates: readonly string[]) =>
  rowsOf<{ userId: string; workDate: string }>(
    tx,
    sql`SELECT DISTINCT user_id::text AS "userId", work_date::text AS "workDate"
    FROM shifts WHERE user_id = ANY(${sql.param(userIds)}::uuid[]) AND work_date = ANY(${sql.param(dates)}::date[])`,
  );

export async function overlapDates(
  tx: Tx,
  rows: readonly NewShift[],
  replacing?: { branchId: string; userId: string; workDate: string },
) {
  const dates = new Set<string>();
  for (let i = 0; i < rows.length; i += 250) {
    const values = rows.slice(i, i + 250).map(
      (r) => sql`(${r.id ?? null}::uuid, ${r.userId}::uuid,
      ${r.workDate}::date, ${new Date(r.startsAt).toISOString()}::timestamptz, ${new Date(r.endsAt).toISOString()}::timestamptz)`,
    );
    const conflicts = await rowsOf<{ workDate: string }>(
      tx,
      sql`SELECT DISTINCT n.work_date::text AS "workDate"
      FROM (VALUES ${sql.join(values, sql`, `)}) AS n(id, user_id, work_date, starts_at, ends_at)
      JOIN shifts s ON s.user_id = n.user_id AND s.starts_at < n.ends_at AND s.ends_at > n.starts_at
        AND s.id IS DISTINCT FROM n.id
      ${
        replacing === undefined
          ? sql``
          : sql`WHERE NOT (s.branch_id = ${replacing.branchId}::uuid
        AND s.user_id = ${replacing.userId}::uuid AND s.work_date = ${replacing.workDate}::date)`
      }`,
    );
    for (const r of conflicts) dates.add(r.workDate);
  }
  return [...dates].sort();
}

export const deleteDay = async (tx: Tx, branchId: string, userId: string, workDate: string) =>
  (
    await tx.execute(sql`DELETE FROM shifts WHERE branch_id = ${branchId}::uuid AND user_id = ${userId}::uuid
    AND work_date = ${workDate}::date RETURNING id`)
  ).rows.length;

export async function insertShifts(
  tx: Tx,
  branchId: string,
  createdBy: string,
  rows: readonly NewShift[],
) {
  const inserted = rows.map((r) => ({ ...r, id: uuidv7() }));
  for (let i = 0; i < inserted.length; i += 250) {
    const values = inserted.slice(i, i + 250).map(
      (r) => sql`(${r.id}::uuid,
      current_setting('app.tenant_id')::uuid, ${branchId}::uuid, ${r.userId}::uuid,
      ${r.templateId}::uuid, ${r.workDate}::date, ${new Date(r.startsAt).toISOString()}::timestamptz,
      ${new Date(r.endsAt).toISOString()}::timestamptz, ${createdBy}::uuid, ${r.version})`,
    );
    await tx.execute(sql`INSERT INTO shifts (id, tenant_id, branch_id, user_id, template_id,
      work_date, starts_at, ends_at, created_by, version) VALUES ${sql.join(values, sql`, `)}`);
  }
  return inserted;
}

// Lock template metadata after performer locks; read segments in a fresh statement after waiting.
export const segmentsOfTemplate = (tx: Tx, branchId: string, templateId: string) =>
  findTemplate(tx, branchId, templateId, true);

export async function loadAffectedInputs(
  tx: Tx,
  branchId: string,
  userId: string,
  fromMs: number,
  toMs: number,
) {
  branchId = branchId.toLowerCase();
  const settings = await rowsOf<{ useShifts: boolean }>(
    tx,
    sql`SELECT use_shifts AS "useShifts"
    FROM branch_booking_settings WHERE branch_id = ${branchId}::uuid`,
  );
  const useShifts = settings[0]?.useShifts ?? false;
  if (!useShifts) return { useShifts, branchId, shifts: [], timeOff: [], appointments: [] };
  const from = new Date(fromMs).toISOString(),
    to = new Date(toMs).toISOString();
  const appointments = await rowsOf<AffectedAppointmentInput & Record<string, unknown>>(
    tx,
    sql`
    SELECT id::text, status, performer_user_id::text AS "performerUserId",
      extract(epoch FROM starts_at)::double precision * 1000 AS "startsAt",
      extract(epoch FROM blocked_until)::double precision * 1000 AS "blockedUntil"
    FROM appointments WHERE branch_id = ${branchId}::uuid AND performer_user_id = ${userId}::uuid
      AND starts_at < ${to}::timestamptz AND blocked_until > ${from}::timestamptz
      AND status IN ('pending', 'confirmed', 'checked_in') ORDER BY id`,
  );
  // Fetch complete appointment windows, including any portion beyond the changed dates.
  let left = fromMs,
    right = toMs;
  for (const a of appointments) {
    left = Math.min(left, a.startsAt);
    right = Math.max(right, a.blockedUntil);
  }
  const start = new Date(left).toISOString(),
    end = new Date(right).toISOString();
  const shifts = await rowsOf<ShiftSegment & Record<string, unknown>>(
    tx,
    sql`SELECT user_id::text AS "userId",
    branch_id::text AS "branchId", extract(epoch FROM starts_at)::double precision * 1000 AS "startMs",
    extract(epoch FROM ends_at)::double precision * 1000 AS "endMs" FROM shifts
    WHERE user_id = ${userId}::uuid AND starts_at < ${end}::timestamptz AND ends_at > ${start}::timestamptz`,
  );
  const timeOff = await rowsOf<TimeOffWindow & Record<string, unknown>>(
    tx,
    sql`SELECT user_id::text AS "userId", status,
    extract(epoch FROM starts_at)::double precision * 1000 AS "startMs",
    extract(epoch FROM ends_at)::double precision * 1000 AS "endMs" FROM time_off_requests
    WHERE user_id = ${userId}::uuid AND starts_at < ${end}::timestamptz AND ends_at > ${start}::timestamptz AND status = 'approved'`,
  );
  const weekly = await rowsOf<WeeklyScheduleSegment & Record<string, unknown>>(
    tx,
    sql`SELECT w.user_id::text AS "userId", w.branch_id::text AS "branchId", w.weekday::int AS "weekday",
      to_char(g.starts_local, 'HH24:MI') AS "startsLocal", to_char(g.ends_local, 'HH24:MI') AS "endsLocal"
    FROM staff_weekly_schedules w
    JOIN shift_template_segments g ON g.tenant_id = w.tenant_id AND g.template_id = w.template_id
      AND g.branch_id = w.branch_id
    WHERE w.branch_id = ${branchId}::uuid AND w.user_id = ${userId}::uuid
    ORDER BY w.weekday, g.starts_local`,
  );
  return {
    useShifts,
    branchId,
    shifts,
    timeOff,
    weekly,
    dates: localDatesCovering(left, right),
    timeZone: 'Asia/Ho_Chi_Minh',
    appointments,
  };
}
