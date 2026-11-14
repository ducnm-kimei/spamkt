// S3-16e; US-INB-15; brainstorm §3.8; CLAUDE.md invariants 1, 2, 7: response time report, one
// statement inside the caller's withTenant (RLS). Two sources only: the first responses
// (conversation_response_events, scope { branchId, ownedBy: responder }) and the open waits of
// conversations (scope { branchId } only: an `own` scope never sees them). Out of scope = not
// counted. Both tables keep their names (no alias): the scope predicates name their columns.
// Only ids, staff names, branch names and numbers come out; no chat text, no client identity.
import { RESPONSE_REPORT_MAX_ROWS, type ResponseMetrics } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { conversationResponseEvents, conversations } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { type ScopeAccess, scopePredicate } from '../rbac/scope-sql.js';

/** [start, end) in canonical UTC timestamps, computed by the database from Vietnam days. */
export interface ReportRange {
  readonly start: string;
  readonly end: string;
}

type Counts = Omit<ResponseMetrics, 'withinSlaRate'>;
type Branch = { branchId: string; branchName: string };
type Responder = { origin: 'staff' | 'other_device'; userId: string | null; name: string | null };
export interface ResponseTimeRows {
  readonly totals: ResponseMetrics;
  readonly byBranch: (ResponseMetrics & Branch)[];
  readonly byResponder: (ResponseMetrics & Responder)[];
}

/** The report statement (exported for EXPLAIN in the performance test). */
export function buildResponseTimeReportQuery(
  access: ScopeAccess,
  range: ReportRange,
  slaMinutes: number | null,
): SQL {
  const start = sql`${range.start}::timestamptz`;
  const end = sql`${range.end}::timestamptz`;
  const minutes = sql`${slaMinutes}::int`;
  const events = scopePredicate(
    {
      branchId: conversationResponseEvents.branchId,
      ownedBy: conversationResponseEvents.responderUserId,
    },
    access,
  );
  const waits = scopePredicate({ branchId: conversations.branchId }, access);
  // Per group: distinct conversations, responses, responses within the threshold (NULL threshold:
  // the comparison is never true), open waits past it, rounded percentiles (NULL without one).
  const metrics = sql`count(DISTINCT conversation_id)::int AS "conversations",
    count(response_seconds)::int AS "answered",
    (count(*) FILTER (WHERE response_seconds <= ${minutes} * 60))::int AS "answeredWithinSla",
    (count(*) FILTER (WHERE overdue))::int AS "overdueOpen",
    round(percentile_cont(0.5) WITHIN GROUP (ORDER BY response_seconds))::int AS "medianSeconds",
    round(percentile_cont(0.9) WITHIN GROUP (ORDER BY response_seconds))::int AS "p90Seconds"`;
  return sql`WITH ev AS (
      SELECT conversation_id, branch_id, responder_user_id, origin, response_seconds,
        false AS overdue
      FROM conversation_response_events
      WHERE inbound_at >= ${start} AND inbound_at < ${end} AND responded_at >= ${start}
        AND ${events}
    ), wt AS (
      SELECT id AS conversation_id, branch_id, NULL::uuid AS responder_user_id,
        NULL::text AS origin, NULL::int AS response_seconds,
        coalesce(awaiting_reply_since <= now() - make_interval(mins => ${minutes}), false)
          AS overdue
      FROM conversations
      WHERE awaiting_reply_since >= ${start} AND awaiting_reply_since < ${end} AND ${waits}
    ), waits AS (
      SELECT * FROM ev UNION ALL SELECT * FROM wt
    ), branch_rows AS (
      SELECT g.*, b.name AS "branchName" FROM (
        SELECT branch_id AS "branchId", ${metrics} FROM waits GROUP BY branch_id
      ) g JOIN branches b ON b.id = g."branchId"
      ORDER BY b.name, g."branchId" LIMIT ${RESPONSE_REPORT_MAX_ROWS}
    ), responder_rows AS (
      SELECT g.*, CASE WHEN g.origin = 'staff' THEN u.full_name END AS "name" FROM (
        SELECT origin, responder_user_id AS "userId", ${metrics}
        FROM ev GROUP BY origin, responder_user_id
      ) g LEFT JOIN users u ON u.id = g."userId"
      ORDER BY g."answered" DESC, g.origin, g."userId" LIMIT ${RESPONSE_REPORT_MAX_ROWS}
    )
    SELECT (SELECT row_to_json(t) FROM (SELECT ${metrics} FROM waits) t) AS "totals",
      coalesce((SELECT json_agg(r ORDER BY r."branchName", r."branchId") FROM branch_rows r),
        '[]'::json) AS "byBranch",
      coalesce((SELECT json_agg(r ORDER BY r."answered" DESC, r.origin, r."userId")
        FROM responder_rows r), '[]'::json) AS "byResponder"`;
}

/** answeredWithinSla / (answered + overdueOpen); null when the SLA is off or nothing counts. */
function withRate<T extends Counts>(row: T, slaMinutes: number | null): T & ResponseMetrics {
  const base = row.answered + row.overdueOpen;
  const withinSlaRate = slaMinutes === null || base === 0 ? null : row.answeredWithinSla / base;
  return { ...row, withinSlaRate };
}

/** Totals, by branch and by responder for `access` over [range.start, range.end). */
export async function responseTimeReport(
  tx: Tx,
  access: ScopeAccess,
  range: ReportRange,
  slaMinutes: number | null,
): Promise<ResponseTimeRows> {
  const { rows } = await tx.execute<{
    totals: Counts;
    byBranch: (Counts & Branch)[];
    byResponder: (Counts & Responder)[];
  }>(buildResponseTimeReportQuery(access, range, slaMinutes));
  const row = rows[0]!;
  return {
    totals: withRate(row.totals, slaMinutes),
    byBranch: row.byBranch.map((r) => withRate(r, slaMinutes)),
    byResponder: row.byResponder.map((r) => withRate(r, slaMinutes)),
  };
}
