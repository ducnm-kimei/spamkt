// S6-07b; CLAUDE.md invariants 1, 2, 7. Read-only counts for a segment preview inside the caller's
// withTenant: a fixed number of statements however many customers match, no message content out.
import {
  buildSegmentParts,
  buildSegmentWhere,
  campaignCustomerName,
  customerListName,
  maskPhone,
  maskPhonesInText,
  type SegmentFilter,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { customerBlockedSql } from '../channel/blocked-contacts.js';
import { type CustomerAccess, customerScopeWhere } from '../customer/customer-scope.js';

/** `buildSegmentWhere` output as a drizzle fragment: fixed text raw, every `$n` a bound parameter. */
export function whereFragment(built: { sql: string; params: unknown[] }): SQL {
  const parts = built.sql.split(/\$(\d+)/);
  const chunks: SQL[] = [];
  parts.forEach((part, i) => {
    if (i % 2 === 0) {
      if (part !== '') chunks.push(sql.raw(part));
    } else chunks.push(sql`${sql.param(built.params[Number(part) - 1])}`);
  });
  return sql.join(chunks, sql``);
}

/** Q1: ids of the non-merged customers matching the filter. */
export async function matchingCustomerIds(tx: Tx, filter: SegmentFilter): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT c.id::text AS id FROM customers c
      WHERE ${whereFragment(buildSegmentWhere(filter, 1))} AND NOT ${customerBlockedSql(sql`c.id`)}`,
  );
  return rows.map((r) => r.id);
}

export type PreviewRow = {
  id: string;
  matched: boolean;
  included: boolean;
  excluded: boolean;
  synced: boolean;
};

/** Q1 for a filter with listed ids: one statement, the flags per candidate (matched by conditions or
 * listed as included), so the service can count what the lists added and removed. */
export async function previewRows(tx: Tx, filter: SegmentFilter): Promise<PreviewRow[]> {
  const p = buildSegmentParts(filter, 1);
  const f = (s: string | null) =>
    s === null ? sql`false` : whereFragment({ sql: s, params: p.params });
  const { rows } = await tx.execute<PreviewRow>(sql`
    SELECT c.id::text AS id, (${f(p.cond)}) AS matched, (${f(p.include)}) AS included,
      (${f(p.exclude)}) AS excluded, (c.source = 'zalo_sync') AS synced
    FROM customers c
    WHERE ${f(p.guard)} AND ((${f(p.cond)}) OR (${f(p.include)}))
      AND NOT ${customerBlockedSql(sql`c.id`)}`);
  return rows;
}

/** Pure: ids kept after the lists, and the counts the preview reports (D5: a listed friend-list
 * customer is never added, so it counts as added and removed at once). */
export function tallyPreviewRows(rows: readonly PreviewRow[]): {
  ids: string[];
  total: number;
  includedAdded: number;
  excludedRemoved: number;
} {
  const ids: string[] = [];
  let total = 0;
  let includedAdded = 0;
  let excludedRemoved = 0;
  for (const r of rows) {
    const reachable = r.matched || (r.included && !r.synced);
    if (r.matched) total += 1;
    if (!r.matched && r.included) includedAdded += 1;
    if ((reachable && r.excluded) || (!r.matched && r.included && r.synced)) excludedRemoved += 1;
    if (reachable && !r.excluded) ids.push(r.id);
  }
  return { ids, total, includedAdded, excludedRemoved };
}

export type ContactFacts = {
  id: string;
  hasThread: boolean;
  statuses: string[];
  lastContactAt: number | null;
};

/** Q2: per customer, the facts decideRecipient needs; customers without a conversation still get a row. */
export async function contactFacts(
  tx: Tx,
  ids: readonly string[],
  channelAccountId: string,
): Promise<ContactFacts[]> {
  const { rows } = await tx.execute<ContactFacts>(sql`
    SELECT i.id::text AS id,
      coalesce(bool_or(cv.channel_account_id = ${channelAccountId}::uuid), false) AS "hasThread",
      coalesce(array_agg(DISTINCT cv.status) FILTER (WHERE cv.id IS NOT NULL), '{}') AS statuses,
      (extract(epoch FROM greatest(max(cv.last_inbound_at), max(m.sent_at))) * 1000)::float8
        AS "lastContactAt"
    FROM unnest(${sql.param(ids)}::uuid[]) AS i(id)
    LEFT JOIN conversations cv ON cv.tenant_id = current_setting('app.tenant_id')::uuid
      AND cv.customer_id = i.id AND cv.thread_type = 'user'
    LEFT JOIN messages m ON m.tenant_id = cv.tenant_id AND m.conversation_id = cv.id
      AND m.origin IN ('staff', 'other_device') AND m.sent_at >= now() - interval '24 hours'
    GROUP BY i.id`);
  return rows;
}

/** The tenant's raw `settings.campaign` (effectiveCampaignSettings reads it). */
export async function tenantCampaignSettings(tx: Tx): Promise<unknown> {
  const { rows } = await tx.execute<{ campaign: unknown }>(
    sql`SELECT settings->'campaign' AS campaign FROM tenants WHERE id = current_setting('app.tenant_id')::uuid`,
  );
  return rows[0]?.campaign ?? null;
}

type SampleRow = {
  id: string;
  nickname: string | null;
  fullName: string | null;
  displayName: string | null;
  customerCode: string | null;
  phone: string | null;
};

/** Q4: up to `limit` of `ids` inside the customer.view scope, newest first; the phone is always masked.
 * The ids are joined from unnest, never `= ANY(array)`: over fresh (unanalyzed) rows the planner
 * seq-scans customers and ANY compares each row with the whole array (20000 ids: statement_timeout).
 * `name` follows the staff list rule (with the code); `greetingName` is what a message would say. */
export async function sampleCustomers(
  tx: Tx,
  access: CustomerAccess,
  ids: readonly string[],
  limit: number,
) {
  if (ids.length === 0) return [];
  const { rows } = await tx.execute<SampleRow>(sql`
    SELECT customers.id::text AS id, customers.nickname, customers.full_name AS "fullName",
      customers.display_name AS "displayName", customers.customer_code AS "customerCode",
      (SELECT i.value FROM customer_identities i WHERE i.tenant_id = customers.tenant_id
        AND i.customer_id = customers.id AND i.kind = 'phone'
        ORDER BY i.created_at, i.id LIMIT 1) AS phone
    FROM (SELECT DISTINCT u.id FROM unnest(${sql.param(ids)}::uuid[]) AS u(id)) AS s
    JOIN customers ON customers.id = s.id
    WHERE ${customerScopeWhere(access)}
    ORDER BY customers.created_at DESC, customers.id DESC LIMIT ${limit}`);
  return rows.map((r) => ({
    id: r.id,
    name: customerListName(r, maskPhonesInText).label,
    greetingName: campaignCustomerName(r.fullName, r.displayName),
    phone: r.phone === null ? null : maskPhone(r.phone),
  }));
}

/** Q3: the `ids` whose merge root has an `opted_out` row (same rule as optedOutCustomerIds), as one
 * set-based statement: the per-id correlated lookup of optedOutCustomerIds rescans customers for every
 * opt-out row, quadratic at 20000 ids (statement_timeout). Ids come back as lowercase uuid text. */
export async function optedOutAmong(tx: Tx, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await tx.execute<{ id: string }>(sql`
    WITH opted AS (
      SELECT DISTINCT coalesce(c.merged_into_id, c.id) AS root
      FROM opt_outs o
      JOIN customers c ON c.tenant_id = o.tenant_id AND c.id = o.customer_id
      WHERE o.tenant_id = current_setting('app.tenant_id')::uuid AND o.status = 'opted_out')
    SELECT k.id::text AS id
    FROM (SELECT DISTINCT u.id FROM unnest(${sql.param(ids)}::uuid[]) AS u(id)) AS s
    JOIN customers k ON k.tenant_id = current_setting('app.tenant_id')::uuid AND k.id = s.id
    JOIN opted ON opted.root = coalesce(k.merged_into_id, k.id)`);
  return new Set(rows.map((r) => r.id));
}
