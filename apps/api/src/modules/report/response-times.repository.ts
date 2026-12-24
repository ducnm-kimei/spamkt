// S3-16e; US-INB-15; brainstorm §3.8; CLAUDE.md invariants 1, 2, 7: response time report, one
// statement inside the caller's withTenant (RLS). Two sources only: the first responses
// (conversation_response_events joined to their conversation, scope { the account's branch list,
// ownedBy: responder }) and the open waits of conversations (scope: the account's branch list
// only; an `own` scope never sees them). Out of scope = not counted. Both tables keep their names
// (no alias): the scope predicates name their columns.
// S15-04b (ADR 0003 M8; permissions.md §7.13): rows by Zalo account, not by branch; a branch scope
// or filter = the accounts listed for those branches (channel_account_branches); the totals count
// each conversation once, however many branches list its account. A removed account still counts
// (its row stays, named or not).
// S15-26a: the scope's account set (the accounts listed for the scope's or the filter's branches)
// is ONE uncorrelated array subquery, `account = ANY (ARRAY(SELECT ...))`: Postgres plans it
// as an InitPlan, evaluated once per statement whatever the statistics. The shared
// `account IN (SELECT ...)` of accountInBranches is a per-row SubPlan, cheap only when the planner
// picks the hashed form; with stale statistics it picked the plain one, rescanned for each of the
// 30,000 events (branch p95 7 s in the sprint gate). Same semantics: `IS TRUE` keeps it fail-closed
// (a NULL account never matches), an empty set matches nothing.
// S15-26a: the events are joined to their conversation (set-based) and the statement runs with
// nested loops disabled (withoutNestedLoops). Postgres prices an unparameterized nested loop at
// 1 row x 1 row when statistics are missing or stale (a fresh rolled-back fixture, a table that
// never got ANALYZE) and then rescans every conversation of the tenant for each event (events x
// conversations: 7 s in the sprint gate, over the 20 s timeout at 10,000 conversations). With
// nested loops disabled the planner joins with a hash or merge join whatever the statistics. The
// setting is transaction-local and restored afterwards, so the caller's other statements keep the
// default planner.
// Only ids, staff names, account names and numbers come out; no chat text, no client identity.
import { RESPONSE_REPORT_MAX_ROWS, type ResponseMetrics } from '@spamkt/shared';
import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { conversationNotInBlockedSetSql } from '../channel/blocked-contacts.js';
import { conversationResponseEvents, conversations } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { type ScopeAccess, type ScopedResource, scopePredicate } from '../rbac/scope-sql.js';

/** [start, end) in canonical UTC timestamps, computed by the database from Vietnam days. */
export interface ReportRange {
  readonly start: string;
  readonly end: string;
}

type Counts = Omit<ResponseMetrics, 'withinSlaRate'>;
type Account = { channelAccountId: string; channelAccountName: string | null };
type Responder = { origin: 'staff' | 'other_device'; userId: string | null; name: string | null };
export interface ResponseTimeRows {
  readonly totals: ResponseMetrics;
  readonly byChannelAccount: (ResponseMetrics & Account)[];
  readonly byResponder: (ResponseMetrics & Responder)[];
}

/**
 * `account` is listed for one of `branchIds` (channel_account_branches of the current tenant). The
 * account set is an InitPlan (computed once), never a per-row SubPlan: see the header.
 */
function accountInBranchesOnce(account: SQLWrapper, branchIds: readonly string[]): SQL {
  const ids = sql.join(
    branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  return sql`((${account}) = ANY (ARRAY(SELECT cab.channel_account_id
    FROM channel_account_branches cab WHERE cab.tenant_id = current_setting('app.tenant_id')::uuid
      AND cab.branch_id IN (${ids})))) IS TRUE`;
}

/** Open waits: branch part only (an `own` scope matches nothing), as CONVERSATION_BRANCH. */
const WAIT_BRANCH: ScopedResource = {
  branchIn: (ids) => accountInBranchesOnce(conversations.channelAccountId, ids),
};

/** Response events joined to their conversation: branch part on its account, own on the responder. */
const EVENT_SCOPE: ScopedResource = {
  branchIn: (ids) => accountInBranchesOnce(conversations.channelAccountId, ids),
  ownedBy: conversationResponseEvents.responderUserId,
};

/**
 * Runs `fn` with `enable_nestloop` off for the current transaction (see the header: without
 * statistics the planner picks a nested loop rescanning the tenant's conversations per event),
 * then restores the previous value whether `fn` resolves or throws. A failing restore (the
 * transaction already aborted by `fn`'s error) never masks that error.
 */
export async function withoutNestedLoops<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
  const { rows } = await tx.execute<{ previous: string }>(
    sql`SELECT current_setting('enable_nestloop') AS "previous"`,
  );
  const previous = rows[0]!.previous;
  await tx.execute(sql`SELECT set_config('enable_nestloop', 'off', true)`);
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    try {
      await tx.execute(sql`SELECT set_config('enable_nestloop', ${previous}, true)`);
    } catch {
      // The transaction is already aborted by fn's error: that error is the real one.
    }
    throw error;
  }
  await tx.execute(sql`SELECT set_config('enable_nestloop', ${previous}, true)`);
  return result;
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
  const events = scopePredicate(EVENT_SCOPE, access);
  const waits = scopePredicate(WAIT_BRANCH, access);
  // Per group: distinct conversations, responses, responses within the threshold (NULL threshold:
  // the comparison is never true), open waits past it, rounded percentiles (NULL without one).
  const metrics = sql`count(DISTINCT conversation_id)::int AS "conversations",
    count(response_seconds)::int AS "answered",
    (count(*) FILTER (WHERE response_seconds <= ${minutes} * 60))::int AS "answeredWithinSla",
    (count(*) FILTER (WHERE overdue))::int AS "overdueOpen",
    round(percentile_cont(0.5) WITHIN GROUP (ORDER BY response_seconds))::int AS "medianSeconds",
    round(percentile_cont(0.9) WITHIN GROUP (ORDER BY response_seconds))::int AS "p90Seconds"`;
  return sql`WITH ev AS (
      SELECT conversation_response_events.conversation_id, conversations.channel_account_id,
        conversation_response_events.responder_user_id, conversation_response_events.origin,
        conversation_response_events.response_seconds, false AS overdue
      FROM conversation_response_events
      JOIN conversations ON conversations.tenant_id = conversation_response_events.tenant_id
        AND conversations.id = conversation_response_events.conversation_id
      WHERE conversation_response_events.inbound_at >= ${start}
        AND conversation_response_events.inbound_at < ${end}
        AND conversation_response_events.responded_at >= ${start} AND ${events}
        AND ${conversationNotInBlockedSetSql()}
    ), wt AS (
      SELECT id AS conversation_id, channel_account_id, NULL::uuid AS responder_user_id,
        NULL::text AS origin, NULL::int AS response_seconds,
        coalesce(awaiting_reply_since <= now() - make_interval(mins => ${minutes}), false)
          AS overdue
      FROM conversations
      WHERE awaiting_reply_since >= ${start} AND awaiting_reply_since < ${end} AND ${waits}
        AND ${conversationNotInBlockedSetSql()}
    ), waits AS (
      SELECT * FROM ev UNION ALL SELECT * FROM wt
    ), account_rows AS (
      SELECT g.*, a.display_name AS "channelAccountName" FROM (
        SELECT channel_account_id AS "channelAccountId", ${metrics}
        FROM waits GROUP BY channel_account_id
      ) g JOIN channel_accounts a ON a.tenant_id = current_setting('app.tenant_id')::uuid
        AND a.id = g."channelAccountId"
      ORDER BY a.display_name NULLS LAST, g."channelAccountId" LIMIT ${RESPONSE_REPORT_MAX_ROWS}
    ), responder_rows AS (
      SELECT g.*, CASE WHEN g.origin = 'staff' THEN u.full_name END AS "name" FROM (
        SELECT origin, responder_user_id AS "userId", ${metrics}
        FROM ev GROUP BY origin, responder_user_id
      ) g LEFT JOIN users u ON u.id = g."userId"
      ORDER BY g."answered" DESC, g.origin, g."userId" LIMIT ${RESPONSE_REPORT_MAX_ROWS}
    )
    SELECT (SELECT row_to_json(t) FROM (SELECT ${metrics} FROM waits) t) AS "totals",
      coalesce((SELECT json_agg(r ORDER BY r."channelAccountName" NULLS LAST,
        r."channelAccountId") FROM account_rows r), '[]'::json) AS "byChannelAccount",
      coalesce((SELECT json_agg(r ORDER BY r."answered" DESC, r.origin, r."userId")
        FROM responder_rows r), '[]'::json) AS "byResponder"`;
}

/** answeredWithinSla / (answered + overdueOpen); null when the SLA is off or nothing counts. */
function withRate<T extends Counts>(row: T, slaMinutes: number | null): T & ResponseMetrics {
  const base = row.answered + row.overdueOpen;
  const withinSlaRate = slaMinutes === null || base === 0 ? null : row.answeredWithinSla / base;
  return { ...row, withinSlaRate };
}

/** Totals, by Zalo account and by responder for `access` over [range.start, range.end). */
export async function responseTimeReport(
  tx: Tx,
  access: ScopeAccess,
  range: ReportRange,
  slaMinutes: number | null,
): Promise<ResponseTimeRows> {
  const { rows } = await withoutNestedLoops(tx, () =>
    tx.execute<{
      totals: Counts;
      byChannelAccount: (Counts & Account)[];
      byResponder: (Counts & Responder)[];
    }>(buildResponseTimeReportQuery(access, range, slaMinutes)),
  );
  const row = rows[0]!;
  return {
    totals: withRate(row.totals, slaMinutes),
    byChannelAccount: row.byChannelAccount.map((r) => withRate(r, slaMinutes)),
    byResponder: row.byResponder.map((r) => withRate(r, slaMinutes)),
  };
}
