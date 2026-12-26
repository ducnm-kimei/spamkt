// Match import (customer-import-match-spec.md §4.1, §6; Q-66; CLAUDE.md invariants 1, 5, 7). SQL inside
// the caller's withTenant (RLS underneath, never opens one). customer_import_rows holds ids, codes
// and field names only; customer names and aliases read here are never stored or logged.
import type * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { customerNotBlockedSql } from '../../channel/blocked-contacts.js';
import type { Tx } from '../../../platform/db/index.js';
import type { MatchProfile, MatchResult, MatchRow } from './match-rules.js';

const tenant = sql`current_setting('app.tenant_id')::uuid`;
const utc = (column: string) =>
  sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

/**
 * Every live customer with its Zalo aliases. An alias is found by (account, uid) as well as by the
 * contact's own link: a person who is not a friend has no `channel_contacts.customer_id`. What a
 * merged customer held counts for the one that was kept. `ids`: only these customers.
 */
export async function loadProfiles(tx: Tx, ids?: readonly string[]): Promise<MatchProfile[]> {
  const only = ids && sql`${sql.param([...ids])}::uuid[]`;
  const linkedTo = (column: string) =>
    only
      ? sql`AND ${sql.raw(column)} IN (SELECT id FROM customers
          WHERE id = ANY(${only}) OR merged_into_id = ANY(${only}))`
      : sql``;
  const { rows } = await tx.execute<MatchProfile & Record<string, unknown>>(sql`WITH linked AS (
      SELECT customer_id, id AS contact_id FROM channel_contacts
      WHERE customer_id IS NOT NULL AND kind = 'user' AND alias_name IS NOT NULL
        ${linkedTo('customer_id')}
      UNION
      SELECT i.customer_id, x.id FROM customer_identities i
      JOIN channel_contacts x ON x.tenant_id = i.tenant_id
        AND x.channel_account_id = i.channel_account_id AND x.kind = 'user'
        AND x.external_id = i.value AND x.alias_name IS NOT NULL
      WHERE i.kind = 'zalo_uid' ${linkedTo('i.customer_id')}
    ), aliases AS (
      SELECT COALESCE(c.merged_into_id, c.id) AS id, array_agg(DISTINCT x.alias_name ORDER BY x.alias_name) AS names
      FROM linked l
      JOIN customers c ON c.id = l.customer_id
      JOIN channel_contacts x ON x.id = l.contact_id
      JOIN channel_accounts a ON a.tenant_id = x.tenant_id AND a.id = x.channel_account_id
        AND a.lifecycle = 'active'
      WHERE x.gone_at IS NULL AND x.excluded_at IS NULL
      GROUP BY 1
    ), phones AS (
      SELECT DISTINCT COALESCE(c.merged_into_id, c.id) AS id FROM customer_identities i
      JOIN customers c ON c.id = i.customer_id WHERE i.kind = 'phone' ${linkedTo('i.customer_id')}
    )
    SELECT c.id::text AS "id", c.full_name AS "fullName", c.display_name AS "displayName",
      c.customer_code AS "customerCode",
      EXISTS (SELECT 1 FROM customers m WHERE (m.id = c.id OR m.merged_into_id = c.id)
        AND m.source = 'customer_app') AS "selfNamed", p.id IS NOT NULL AS "hasPhone",
      COALESCE(a.names, '{}') AS "aliases",
      ARRAY(SELECT m.customer_code FROM customers m WHERE m.merged_into_id = c.id
        AND m.customer_code IS NOT NULL ORDER BY m.customer_code) AS "mergedCodes"
    FROM customers c
    LEFT JOIN aliases a ON a.id = c.id
    LEFT JOIN phones p ON p.id = c.id
    WHERE c.merged_into_id IS NULL AND ${customerNotBlockedSql(sql`c.id`)}
      ${only ? sql`AND c.id = ANY(${only})` : sql``}
    ORDER BY c.id`);
  return rows;
}

/** Blind index (hex) -> live customer that stores the phone. */
export async function phoneOwners(tx: Tx, bidx: readonly Buffer[]): Promise<Map<string, string>> {
  if (bidx.length === 0) return new Map();
  const { rows } = await tx.execute<{ h: string; id: string }>(sql`SELECT
      encode(i.value_bidx, 'hex') AS "h", COALESCE(c.merged_into_id, c.id)::text AS "id"
    FROM customer_identities i JOIN customers c ON c.id = i.customer_id
    WHERE i.kind = 'phone' AND i.value_bidx = ANY(${sql.param([...bidx])}::bytea[])`);
  return new Map(rows.map((row) => [row.h, row.id]));
}

export async function insertMatchPreview(
  tx: Tx,
  row: { id: string; createdBy: string; fileKey: string; fileBytes: number },
  results: readonly MatchResult[],
  warnings: ReadonlyMap<number, MatchRow['warning']>,
): Promise<void> {
  const matched = results.filter((r) => r.outcome === 'matched').length;
  await tx.execute(sql`INSERT INTO customer_imports (id, tenant_id, created_by, kind, status,
      file_key, file_bytes, row_count, branch_ids, preview_valid, preview_duplicate,
      preview_invalid, file_expires_at)
    VALUES (${row.id}::uuid, ${tenant}, ${row.createdBy}::uuid, 'match', 'previewed',
      ${row.fileKey}, ${row.fileBytes}, ${results.length}, '{}', ${matched}, 0,
      ${results.length - matched}, now() + interval '168 hours')`);
  const values = results.map((r) => ({
    row_number: r.row,
    outcome: r.outcome,
    matched_by: r.outcome === 'matched' ? r.matchedBy : null,
    reason: r.outcome === 'matched' ? null : r.reason,
    customer_id: r.outcome === 'matched' ? r.customerId : null,
    hint_customer_id: r.outcome === 'matched' ? null : r.hintCustomerId,
    warning: warnings.get(r.row) ?? null,
    candidate_ids: r.outcome === 'matched' ? null : (r.candidateIds ?? null),
  }));
  await tx.execute(sql`INSERT INTO customer_import_rows (tenant_id, import_id, row_number, outcome,
      matched_by, reason, customer_id, hint_customer_id, warning, candidate_ids)
    SELECT ${tenant}, ${row.id}::uuid, v.* FROM jsonb_to_recordset(${JSON.stringify(values)}::jsonb)
      AS v(row_number int, outcome text, matched_by text, reason text, customer_id uuid,
        hint_customer_id uuid, warning text, candidate_ids uuid[])
    ORDER BY COALESCE(v.customer_id, v.hint_customer_id)`); // foreign keys lock customers in id order
}

export async function countRows(tx: Tx, id: string) {
  const { rows } = await tx.execute<{ matched: number; applied: number; unmatched: number }>(sql`
    SELECT count(*) FILTER (WHERE outcome = 'matched')::int AS "matched",
      count(applied_at)::int AS "applied",
      count(*) FILTER (WHERE outcome = 'unmatched')::int AS "unmatched"
    FROM customer_import_rows WHERE import_id = ${id}::uuid`);
  return rows[0]!;
}

/** Visible only to its creator (the tenant itself is already RLS-scoped). */
export async function matchStatusOf(
  tx: Tx,
  id: string,
  createdBy: string,
): Promise<shared.CustomerMatchImport | undefined> {
  const { rows } = await tx.execute<
    Omit<shared.CustomerMatchImport, 'matched' | 'applied' | 'unmatched' | 'matchedBy' | 'reasons'>
  >(sql`SELECT id::text AS "id", status, row_count AS "rowCount",
      processed_rows AS "processedRows", failure_code AS "failureCode",
      ${utc('created_at')} AS "createdAt", ${utc('completed_at')} AS "completedAt",
      ${utc('file_expires_at')} AS "fileExpiresAt", file_deleted_at IS NULL AS "fileAvailable",
      CASE WHEN segment_id IS NOT NULL THEN jsonb_build_object('id', segment_id,
        'channelAccountId', lookup_account_id, 'lookupStatus', lookup_status) END AS "segment"
    FROM customer_imports
    WHERE id = ${id}::uuid AND created_by = ${createdBy}::uuid AND kind = 'match'`);
  if (rows[0] === undefined) return undefined;
  const groups = await tx.execute<{ kind: string | null; reason: string | null; n: number }>(sql`
    SELECT matched_by AS "kind", reason, count(*)::int AS "n"
    FROM customer_import_rows WHERE import_id = ${id}::uuid GROUP BY 1, 2`);
  const pick = (key: 'kind' | 'reason') =>
    Object.fromEntries(groups.rows.filter((g) => g[key] !== null).map((g) => [g[key], g.n]));
  return {
    ...rows[0],
    ...(await countRows(tx, id)),
    matchedBy: pick('kind') as shared.CustomerMatchImport['matchedBy'],
    reasons: pick('reason') as shared.CustomerMatchImport['reasons'],
  };
}

export async function matchFileOf(tx: Tx, id: string, createdBy: string) {
  const { rows } = await tx.execute<{ fileKey: string; fileAvailable: boolean }>(sql`SELECT
      file_key AS "fileKey", file_deleted_at IS NULL AS "fileAvailable"
    FROM customer_imports
    WHERE id = ${id}::uuid AND created_by = ${createdBy}::uuid AND kind = 'match'`);
  return rows[0];
}

export type StoredMatchRow = {
  row: number;
  outcome: shared.CustomerMatchOutcome;
  matchedBy: shared.CustomerMatchKind | null;
  reason: shared.CustomerMatchReason | null;
  warning: shared.CustomerMatchWarning | null;
  filled: shared.CustomerMatchField[];
  kept: shared.CustomerMatchField[];
  /** The matched or suggested customer (the kept one after a merge) and its name on screen. */
  customerId: string | null;
  customerName: string | null;
};

/** Decided rows in sheet order, after `cursor`. */
export async function listRows(
  tx: Tx,
  id: string,
  filter: shared.CustomerMatchRowsQuery & { limit?: number },
): Promise<StoredMatchRow[]> {
  const { rows } = await tx.execute<StoredMatchRow>(sql`SELECT r.row_number AS "row", r.outcome,
      r.matched_by AS "matchedBy", r.reason, r.warning, r.filled_fields AS "filled",
      r.kept_fields AS "kept", k.id::text AS "customerId",
      COALESCE(k.nickname, k.full_name, k.display_name) AS "customerName"
    FROM customer_import_rows r
    LEFT JOIN customers c ON c.id = COALESCE(r.customer_id, r.hint_customer_id)
    LEFT JOIN customers k ON k.id = COALESCE(c.merged_into_id, c.id)
    WHERE r.import_id = ${id}::uuid AND r.outcome = ${filter.outcome}
      AND (${filter.reason ?? null}::text IS NULL OR r.reason = ${filter.reason ?? null})
      AND (${filter.matchedBy ?? null}::text IS NULL OR r.matched_by = ${filter.matchedBy ?? null})
      AND r.row_number > ${filter.cursor ?? 0}
    ORDER BY r.row_number LIMIT ${filter.limit ?? null}::int`);
  return rows;
}

/** Previewed matches among `rowNumbers` that no run has applied yet: row number -> customer. */
export async function pendingMatches(
  tx: Tx,
  id: string,
  rowNumbers: readonly number[],
): Promise<Map<number, string>> {
  const { rows } = await tx.execute<{ row: number; customerId: string }>(sql`SELECT
      row_number AS "row", customer_id::text AS "customerId"
    FROM customer_import_rows
    WHERE import_id = ${id}::uuid AND outcome = 'matched' AND applied_at IS NULL
      AND row_number = ANY(${sql.param([...rowNumbers])}::int[])`);
  return new Map(rows.map((r) => [r.row, r.customerId]));
}

/** Locks customers in ascending id order, as linkZaloPhone does after its phone lock. */
export async function lockCustomers(tx: Tx, ids: readonly string[]): Promise<void> {
  await tx.execute(sql`SELECT 1 FROM customers WHERE id = ANY(${sql.param([...ids])}::uuid[])
    ORDER BY id FOR NO KEY UPDATE`);
}

export async function markApplied(
  tx: Tx,
  id: string,
  row: number,
  done: { filled: string[]; kept: string[]; warning: shared.CustomerMatchWarning | null },
): Promise<void> {
  await tx.execute(sql`UPDATE customer_import_rows SET applied_at = now(), updated_at = now(),
      filled_fields = ${sql.param(done.filled)}::text[], kept_fields = ${sql.param(done.kept)}::text[],
      warning = ${done.warning}
    WHERE import_id = ${id}::uuid AND row_number = ${row}`);
}

/** The evidence no longer holds: the row leaves the matched list, its customer stays as a hint. */
export async function markChanged(tx: Tx, id: string, row: number): Promise<void> {
  await tx.execute(sql`UPDATE customer_import_rows SET outcome = 'unmatched', reason = 'changed',
      matched_by = NULL, hint_customer_id = customer_id, customer_id = NULL, updated_at = now()
    WHERE import_id = ${id}::uuid AND row_number = ${row}`);
}

/** Its rows with only a unique name are looked up on Zalo instead of joined. */
export async function isSegmentList(tx: Tx, id: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 FROM customer_imports
    WHERE id = ${id}::uuid AND segment_id IS NOT NULL`);
  return rows.length > 0;
}

export async function markNameOnly(tx: Tx, id: string, row: number): Promise<void> {
  await tx.execute(sql`UPDATE customer_import_rows SET outcome = 'unmatched', reason = 'name_only',
      matched_by = NULL, hint_customer_id = customer_id, customer_id = NULL, updated_at = now()
    WHERE import_id = ${id}::uuid AND row_number = ${row}`);
}

export async function advance(tx: Tx, id: string, processedRows: number): Promise<void> {
  await tx.execute(sql`UPDATE customer_imports SET processed_rows = ${processedRows},
      version = version + 1, updated_at = now() WHERE id = ${id}::uuid`);
}
