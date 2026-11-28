// S7-06e; CLAUDE.md invariants 1, 2, 6, 7. Bulk reads inside the caller's withTenant only.
import { buildSegmentWhere, DAY_MS, type SegmentFilterV1 } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { COUNTS_AS_SENT } from './campaign-feed.repository.js';
import { whereFragment } from './segment-preview.repository.js';

/** Account reach is independent of the customer's primary branch and customer.view scope. */
export async function candidateCustomerIds(tx: Tx, filter: SegmentFilterV1, accountId: string) {
  // Keep both RLS-filtered scans independent: INTERSECT deduplicates account threads without
  // leaving a join that can choose repeated scans before bulk-insert statistics catch up.
  const { rows } = await tx.execute<{ id: string }>(sql`
    SELECT eligible.id::text AS id FROM (
      SELECT c.id FROM customers c
      WHERE c.tenant_id = current_setting('app.tenant_id')::uuid
        AND ${whereFragment(buildSegmentWhere(filter))}
      INTERSECT
      SELECT cv.customer_id AS id FROM conversations cv
      WHERE cv.tenant_id = current_setting('app.tenant_id')::uuid
        AND cv.channel_account_id = ${accountId}::uuid AND cv.thread_type = 'user'
    ) eligible`);
  return rows.map(({ id }) => id);
}

// Join from ids, avoiding a large ANY comparison for every customer. Recursion also covers older
// profiles when a lineage has more than one merge edge; every descendant retains its root id.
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
      (extract(epoch FROM max(h.created_at)) * 1000)::float8 AS "completedAt"
    FROM lineage l JOIN appointments a
      ON a.tenant_id = current_setting('app.tenant_id')::uuid AND a.customer_id = l.id
    LEFT JOIN appointment_status_history h ON a.status = 'completed'
      AND h.tenant_id = a.tenant_id AND h.appointment_id = a.id AND h.to_status = 'completed'
    GROUP BY l.root, a.id, a.status, a.starts_at`);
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
/** Aggregate each fact separately to avoid multiplying messages, opt-outs and queued steps. */
export async function safetyFacts(tx: Tx, ids: readonly string[], accountId: string, now: number) {
  if (ids.length === 0) return [];
  const { rows } = await tx.execute<SafetyFacts>(sql`
    ${lineageOf(ids)}, contact AS (
      SELECT l.root, bool_or(cv.channel_account_id = ${accountId}::uuid) AS has_thread,
        array_agg(DISTINCT cv.status) AS statuses,
        greatest(max(cv.last_inbound_at), max(m.sent_at)) AS last_contact_at
      FROM lineage l JOIN conversations cv
        ON cv.tenant_id = current_setting('app.tenant_id')::uuid
        AND cv.customer_id = l.id AND cv.thread_type = 'user'
      LEFT JOIN messages m ON m.tenant_id = cv.tenant_id AND m.conversation_id = cv.id
        AND m.origin IN ('staff', 'other_device')
        AND m.sent_at >= ${new Date(now - DAY_MS).toISOString()}::timestamptz
      GROUP BY l.root
    ), opted AS (
      SELECT DISTINCT l.root FROM lineage l JOIN opt_outs o
        ON o.tenant_id = current_setting('app.tenant_id')::uuid AND o.customer_id = l.id
      WHERE o.status = 'opted_out'
    ), frequency AS (
      SELECT l.root, array_agg((extract(epoch FROM q.queued_at) * 1000)::float8) AS times
      FROM lineage l JOIN campaign_recipients q
        ON q.tenant_id = current_setting('app.tenant_id')::uuid AND q.customer_id = l.id
      WHERE ${COUNTS_AS_SENT('q.')}
        AND q.queued_at >= ${new Date(now - 7 * DAY_MS).toISOString()}::timestamptz
      GROUP BY l.root
    )
    SELECT i.id::text AS id, coalesce(c.has_thread, false) AS "hasThread",
      o.root IS NOT NULL AS "optedOut", coalesce(c.statuses, '{}'::text[]) AS statuses,
      (extract(epoch FROM c.last_contact_at) * 1000)::float8 AS "lastContactAt",
      coalesce(f.times, '{}'::float8[]) AS "queuedAtTimes"
    FROM unnest(${sql.param(ids)}::uuid[]) AS i(id)
    LEFT JOIN contact c ON c.root = i.id LEFT JOIN opted o ON o.root = i.id
    LEFT JOIN frequency f ON f.root = i.id`);
  return rows;
}
