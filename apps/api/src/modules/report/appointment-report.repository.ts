// S5-11a; CLAUDE.md invariants 1, 2, 7: appointment report, one statement inside the caller's
// withTenant (RLS). Appointments by the appointment scope (+ UI branch filter, performer filter),
// shifts by the report.view scope; out of scope = not counted. Only ids, staff and branch names and
// numbers come out: no customer column, note or phone is selected.
import {
  APPOINTMENT_REPORT_MAX_ROWS,
  APPOINTMENT_SOURCES,
  APPOINTMENT_STATUSES,
  type AppointmentMetrics,
  type AppointmentSource,
  type AppointmentStatus,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { appointmentScopeWhere } from '../booking/appointment-scope.js';
import { type ScopeAccess, scopePredicate } from '../rbac/scope-sql.js';

/** [start, end) UTC instants and the Vietnam days (YYYY-MM-DD) they come from. */
export interface AppointmentReportRange {
  readonly start: string;
  readonly end: string;
  readonly from: string;
  readonly to: string;
}

export type ReportMetrics = AppointmentMetrics;
export interface AppointmentReportRows {
  readonly totals: ReportMetrics & { unassignedCount: number };
  readonly byBranch: (ReportMetrics & { branchId: string; branchName: string })[];
  readonly byPerformer: (ReportMetrics & { userId: string; name: string | null })[];
  readonly bySource: Record<AppointmentSource, number>;
}

interface Raw {
  byStatus: Partial<Record<AppointmentStatus, number>> | null;
  customerCount: number | null;
  workedMinutes: number | null;
  scheduledMinutes: number | null;
}

const zeroStatuses = (): Record<AppointmentStatus, number> =>
  Object.fromEntries(APPOINTMENT_STATUSES.map((s) => [s, 0])) as Record<AppointmentStatus, number>;

const zeroSources = (): Record<AppointmentSource, number> =>
  Object.fromEntries(APPOINTMENT_SOURCES.map((s) => [s, 0])) as Record<AppointmentSource, number>;

/** Counts to metrics: every status present, no-show rate from the counts. */
function finish(raw: Raw): ReportMetrics {
  const byStatus = { ...zeroStatuses(), ...(raw.byStatus ?? {}) };
  const sample = byStatus.completed + byStatus.no_show;
  return {
    byStatus,
    customerCount: raw.customerCount ?? 0,
    workedMinutes: raw.workedMinutes ?? 0,
    scheduledMinutes: raw.scheduledMinutes ?? 0,
    noShowRate: sample === 0 ? null : byStatus.no_show / sample,
  };
}

export function emptyAppointmentReportRows(): AppointmentReportRows {
  return {
    totals: { ...finish({} as Raw), unassignedCount: 0 },
    byBranch: [],
    byPerformer: [],
    bySource: zeroSources(),
  };
}

/** The report statement. */
export function buildAppointmentReportQuery(
  access: ScopeAccess,
  range: AppointmentReportRange,
  performerUserId: string | undefined,
): SQL {
  const start = sql`${range.start}::timestamptz`;
  const end = sql`${range.end}::timestamptz`;
  const branchFilter = access.branchFilter
    ? sql`AND a.branch_id = ANY(${sql.param([...access.branchFilter])}::uuid[])`
    : sql``;
  const performerA = performerUserId
    ? sql`AND a.performer_user_id = ${performerUserId}::uuid`
    : sql``;
  const performerS = performerUserId ? sql`AND s.user_id = ${performerUserId}::uuid` : sql``;
  const apptScope = appointmentScopeWhere({ userId: access.userId, scope: access.scope! });
  const shiftScope = scopePredicate(
    { branchId: sql`s.branch_id`, ownedBy: sql`s.user_id` },
    access,
  );
  const statusCounts = sql.join(
    APPOINTMENT_STATUSES.map((s) => sql`${s}::text, count(*) FILTER (WHERE status = ${s})::int`),
    sql`, `,
  );
  const sourceCounts = sql.join(
    APPOINTMENT_SOURCES.map((s) => sql`${s}::text, count(*) FILTER (WHERE source = ${s})::int`),
    sql`, `,
  );
  const apptMetrics = sql`json_build_object(${statusCounts}) AS "byStatus",
    (count(DISTINCT customer_id) FILTER (WHERE status = 'completed'))::int AS "customerCount",
    round(coalesce(sum(worked_secs), 0) / 60)::int AS "workedMinutes"`;
  const shiftMinutes = sql`round(coalesce(sum(secs), 0) / 60)::int`;
  return sql`WITH appt AS (
      SELECT a.branch_id, a.performer_user_id, a.status, a.source,
        COALESCE((SELECT merged.merged_into_id FROM customers merged
          WHERE merged.tenant_id = a.tenant_id AND merged.id = a.customer_id), a.customer_id) AS customer_id,
        CASE WHEN a.status = 'completed' AND h.ci IS NOT NULL AND h.co IS NOT NULL AND h.co >= h.ci
          THEN extract(epoch FROM h.co - h.ci) ELSE 0 END AS worked_secs
      FROM appointments a
      LEFT JOIN LATERAL (
        SELECT max(x.created_at) FILTER (WHERE x.to_status = 'checked_in') AS ci,
          max(x.created_at) FILTER (WHERE x.to_status = 'completed') AS co
        FROM appointment_status_history x
        WHERE x.tenant_id = a.tenant_id AND x.appointment_id = a.id
      ) h ON true
      WHERE a.starts_at >= ${start} AND a.starts_at < ${end} AND ${apptScope}
        ${branchFilter} ${performerA}
    ), sh AS (
      SELECT s.branch_id, s.user_id, extract(epoch FROM s.ends_at - s.starts_at) AS secs
      FROM shifts s
      WHERE s.work_date BETWEEN ${range.from}::date AND ${range.to}::date
        AND s.ends_at > s.starts_at AND ${shiftScope} ${performerS}
    ), ab AS (
      SELECT branch_id, ${apptMetrics} FROM appt GROUP BY branch_id
    ), sb AS (
      SELECT branch_id, ${shiftMinutes} AS "scheduledMinutes" FROM sh GROUP BY branch_id
    ), branch_rows AS (
      SELECT k.branch_id AS "branchId", b.name AS "branchName", ab."byStatus",
        ab."customerCount", ab."workedMinutes", sb."scheduledMinutes"
      FROM (SELECT branch_id FROM ab UNION SELECT branch_id FROM sb) k
      JOIN branches b ON b.id = k.branch_id
      LEFT JOIN ab ON ab.branch_id = k.branch_id
      LEFT JOIN sb ON sb.branch_id = k.branch_id
      ORDER BY b.name, k.branch_id LIMIT ${APPOINTMENT_REPORT_MAX_ROWS}
    ), ap AS (
      SELECT performer_user_id AS user_id, ${apptMetrics} FROM appt
      WHERE performer_user_id IS NOT NULL GROUP BY performer_user_id
    ), sp AS (
      SELECT user_id, ${shiftMinutes} AS "scheduledMinutes" FROM sh GROUP BY user_id
    ), performer_rows AS (
      SELECT k.user_id AS "userId", u.full_name AS "name", ap."byStatus",
        ap."customerCount", ap."workedMinutes", sp."scheduledMinutes"
      FROM (SELECT user_id FROM ap UNION SELECT user_id FROM sp) k
      LEFT JOIN users u ON u.id = k.user_id
      LEFT JOIN ap ON ap.user_id = k.user_id
      LEFT JOIN sp ON sp.user_id = k.user_id
      ORDER BY k.user_id LIMIT ${APPOINTMENT_REPORT_MAX_ROWS}
    )
    SELECT (SELECT row_to_json(t) FROM (
        SELECT ${apptMetrics},
          (count(*) FILTER (WHERE performer_user_id IS NULL))::int AS "unassignedCount",
          (SELECT ${shiftMinutes} FROM sh) AS "scheduledMinutes"
        FROM appt) t) AS "totals",
      coalesce((SELECT json_agg(r ORDER BY r."branchName", r."branchId") FROM branch_rows r),
        '[]'::json) AS "byBranch",
      coalesce((SELECT json_agg(r ORDER BY r."userId") FROM performer_rows r),
        '[]'::json) AS "byPerformer",
      (SELECT json_build_object(${sourceCounts}) FROM appt) AS "bySource"`;
}

/** Totals, by branch and by performer for `access` over the range. */
export async function appointmentReport(
  tx: Tx,
  access: ScopeAccess,
  range: AppointmentReportRange,
  performerUserId: string | undefined,
): Promise<AppointmentReportRows> {
  if (access.scope === undefined) return emptyAppointmentReportRows();
  const { rows } = await tx.execute<{
    totals: Raw & { unassignedCount: number };
    byBranch: (Raw & { branchId: string; branchName: string })[];
    byPerformer: (Raw & { userId: string; name: string | null })[];
    bySource: Record<AppointmentSource, number>;
  }>(buildAppointmentReportQuery(access, range, performerUserId));
  const row = rows[0]!;
  return {
    totals: { ...finish(row.totals), unassignedCount: row.totals.unassignedCount },
    byBranch: row.byBranch.map((r) => ({
      branchId: r.branchId,
      branchName: r.branchName,
      ...finish(r),
    })),
    byPerformer: row.byPerformer.map((r) => ({ userId: r.userId, name: r.name, ...finish(r) })),
    bySource: row.bySource,
  };
}
