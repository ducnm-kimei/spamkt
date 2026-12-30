// S7-06e; CLAUDE.md invariants 1, 2, 6, 7. Bulk reads inside the caller's withTenant only.
import {
  buildSegmentWhere,
  type CampaignAudienceOptions,
  DAY_MS,
  type SegmentFilter,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { customerNotBlockedSql } from '../channel/blocked-contacts.js';
import { COUNTS_AS_SENT } from './campaign-feed.repository.js';
import { whereFragment } from './segment-preview.repository.js';

/** Account reach is independent of the customer's primary branch and customer.view scope. */
export async function candidateCustomerIds(tx: Tx, filter: SegmentFilter, accountId: string) {
  // Keep both RLS-filtered scans independent: INTERSECT deduplicates account threads without
  // leaving a join that can choose repeated scans before bulk-insert statistics catch up.
  const { rows } = await tx.execute<{ id: string }>(sql`
    SELECT eligible.id::text AS id FROM (
      SELECT c.id FROM customers c
      WHERE c.tenant_id = current_setting('app.tenant_id')::uuid
        AND ${whereFragment(buildSegmentWhere(filter))}
        AND ${customerNotBlockedSql(sql`c.id`)}
      INTERSECT
      SELECT cv.customer_id AS id FROM conversations cv
      WHERE cv.tenant_id = current_setting('app.tenant_id')::uuid
        AND cv.channel_account_id = ${accountId}::uuid AND cv.thread_type = 'user'
    ) eligible`);
  return rows.map(({ id }) => id);
}

/**
 * S15-08c (ADR 0003 M11, A13): segment matches with a 1-1 thread on ANY account of `accountIds`,
 * each customer once (INTERSECT), limited to `audience` (campaignAudienceWhere: the creator's
 * customer.view). The segment fragment needs the `c` alias and the audience the bare `customers`
 * table, so the audience is probed through its own unaliased scan of the same row.
 */
const candidatesOn = (
  filter: SegmentFilter,
  accountIds: readonly string[],
  audience: SQL,
  options?: CampaignAudienceOptions,
) => sql`
    SELECT c.id FROM customers c
    WHERE c.tenant_id = current_setting('app.tenant_id')::uuid
      AND ${whereFragment(buildSegmentWhere(filter))}
      AND ${customerNotBlockedSql(sql`c.id`)}
      AND EXISTS (SELECT 1 FROM customers
        WHERE customers.tenant_id = c.tenant_id AND customers.id = c.id AND (${audience}))
    INTERSECT
    (SELECT cv.customer_id AS id FROM conversations cv
    WHERE cv.tenant_id = current_setting('app.tenant_id')::uuid
      AND cv.channel_account_id = ANY(${sql.param([...accountIds])}::uuid[])
      AND cv.thread_type = 'user'
    ${
      options?.messageFirst
        ? sql`UNION SELECT ci.customer_id FROM customer_identities ci
      WHERE ci.tenant_id = current_setting('app.tenant_id')::uuid AND ci.kind = 'zalo_uid'
        AND ci.channel_account_id = ANY(${sql.param([...accountIds])}::uuid[])`
        : sql``
    }
    ${
      options?.lookupUnknown
        ? sql`UNION SELECT cp.customer_id FROM customer_identities cp
      WHERE cp.tenant_id = current_setting('app.tenant_id')::uuid AND cp.kind = 'phone'`
        : sql``
    })`;

export async function candidateCustomerIdsOn(
  tx: Tx,
  filter: SegmentFilter,
  accountIds: readonly string[],
  audience: SQL,
): Promise<string[]> {
  if (accountIds.length === 0) return [];
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT eligible.id::text AS id FROM (${candidatesOn(filter, accountIds, audience)}) eligible`,
  );
  return rows.map(({ id }) => id);
}

/** The number of candidateCustomerIdsOn rows, without shipping the ids. */
export async function countCandidatesOn(
  tx: Tx,
  filter: SegmentFilter,
  accountIds: readonly string[],
  audience: SQL,
  options?: CampaignAudienceOptions,
): Promise<number> {
  if (accountIds.length === 0) return 0;
  const { rows } = await tx.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM (${candidatesOn(filter, accountIds, audience, options)}) eligible`,
  );
  return rows[0]?.n ?? 0;
}

// Join from ids, avoiding a large ANY comparison for every customer. Recursion also covers older
// profiles when a lineage has more than one merge edge; every descendant retains its root id.
// The CTE has no statistics, and a tenant's freshly written rows may be missing from the table's
// (e.g. right after an import): joining it to a tenant table can then pick a nested loop that
// rescans every tenant row for each lineage row (O(n*m), past the statement timeout at 20000).
// Callers therefore probe per lineage row through LATERAL ... OFFSET 0 / LIMIT (never flattened
// into a join), an index lookup on (tenant_id, customer_id) whatever the estimates.
const lineageOf = (ids: readonly string[]) => sql`WITH RECURSIVE lineage(root, id) AS (
  SELECT i.id, i.id FROM unnest(${sql.param(ids)}::uuid[]) AS i(id)
  UNION
  SELECT l.root, c.id FROM lineage l JOIN customers c
    ON c.tenant_id = current_setting('app.tenant_id')::uuid AND c.merged_into_id = l.id
)`;

type AppointmentFact = { status: string; startsAt: number; completedAt: number | null };
/** All branches and statuses: no starts_at prefilter may discard a proposed or active blocker. */
export async function reactivationAppointments(tx: Tx, ids: readonly string[]) {
  const result = new Map<string, AppointmentFact[]>();
  if (ids.length === 0) return result;
  const { rows } = await tx.execute<AppointmentFact & { id: string }>(sql`
    ${lineageOf(ids)}
    SELECT l.root::text AS id, a.status,
      (extract(epoch FROM a.starts_at) * 1000)::float8 AS "startsAt",
      (extract(epoch FROM a.completed_at) * 1000)::float8 AS "completedAt"
    FROM lineage l CROSS JOIN LATERAL (
      SELECT a.status, a.starts_at, CASE WHEN a.status = 'completed' THEN (
          SELECT max(h.created_at) FROM appointment_status_history h
          WHERE h.tenant_id = a.tenant_id AND h.appointment_id = a.id AND h.to_status = 'completed'
        ) END AS completed_at
      FROM appointments a
      WHERE a.tenant_id = current_setting('app.tenant_id')::uuid AND a.customer_id = l.id
      OFFSET 0
    ) a`);
  for (const row of rows) {
    const appointments = result.get(row.id) ?? [];
    appointments.push({ status: row.status, startsAt: row.startsAt, completedAt: row.completedAt });
    result.set(row.id, appointments);
  }
  return result;
}

export type SafetyFacts = {
  id: string;
  hasThread: boolean;
  optedOut: boolean;
  statuses: string[];
  lastContactAt: number | null;
  queuedAtTimes: number[];
};
/** Each fact is its own row kind (no multiplying messages, opt-outs and queued steps), grouped
 * once by root: no join between CTEs whose row estimates can be wrong. */
export async function safetyFacts(
  tx: Tx,
  ids: readonly string[],
  accountIds: readonly string[],
  now: number,
) {
  if (ids.length === 0) return [];
  const { rows } = await tx.execute<SafetyFacts>(sql`
    ${lineageOf(ids)}, facts AS (
      SELECT l.root, 'contact' AS kind,
        cv.channel_account_id = ANY(${sql.param([...accountIds])}::uuid[]) AS has_thread,
        cv.status, greatest(cv.last_inbound_at, m.sent_at) AS contact_at, NULL::timestamptz AS queued_at
      FROM lineage l CROSS JOIN LATERAL (
        SELECT cv.id, cv.tenant_id, cv.channel_account_id, cv.status, cv.last_inbound_at
        FROM conversations cv
        WHERE cv.tenant_id = current_setting('app.tenant_id')::uuid
          AND cv.customer_id = l.id AND cv.thread_type = 'user'
        OFFSET 0
      ) cv
      LEFT JOIN messages m ON m.tenant_id = cv.tenant_id AND m.conversation_id = cv.id
        AND m.origin IN ('staff', 'other_device')
        AND m.sent_at >= ${new Date(now - DAY_MS).toISOString()}::timestamptz
      UNION ALL
      SELECT l.root, 'opted', NULL, NULL, NULL, NULL
      FROM lineage l CROSS JOIN LATERAL (
        SELECT 1 FROM opt_outs o
        WHERE o.tenant_id = current_setting('app.tenant_id')::uuid AND o.customer_id = l.id
          AND o.status = 'opted_out'
        LIMIT 1
      ) o
      UNION ALL
      SELECT l.root, 'queued', NULL, NULL, NULL, q.queued_at
      FROM lineage l CROSS JOIN LATERAL (
        SELECT q.queued_at FROM campaign_recipients q
        WHERE q.tenant_id = current_setting('app.tenant_id')::uuid AND q.customer_id = l.id
          AND ${COUNTS_AS_SENT('q.')}
          AND q.queued_at >= ${new Date(now - 7 * DAY_MS).toISOString()}::timestamptz
        OFFSET 0
      ) q
      UNION ALL
      SELECT l.root, 'queued', NULL, NULL, NULL, p.prior_queued_at
      FROM lineage l JOIN campaign_recipients p
        ON p.tenant_id = current_setting('app.tenant_id')::uuid AND p.customer_id = l.id
          AND p.prior_queued_at >= ${new Date(now - 7 * DAY_MS).toISOString()}::timestamptz
      UNION ALL
      SELECT i.id, NULL, NULL, NULL, NULL, NULL FROM unnest(${sql.param(ids)}::uuid[]) AS i(id)
    )
    SELECT f.root::text AS id, coalesce(bool_or(f.has_thread), false) AS "hasThread",
      coalesce(bool_or(f.kind = 'opted'), false) AS "optedOut",
      coalesce(array_agg(DISTINCT f.status) FILTER (WHERE f.kind = 'contact'), '{}'::text[]) AS statuses,
      (extract(epoch FROM max(f.contact_at)) * 1000)::float8 AS "lastContactAt",
      coalesce(array_agg((extract(epoch FROM f.queued_at) * 1000)::float8)
        FILTER (WHERE f.kind = 'queued'), '{}'::float8[]) AS "queuedAtTimes"
    FROM facts f GROUP BY f.root`);
  return rows;
}
