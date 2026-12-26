// Phone lookups of a list uploaded into a segment (segment-import-spec.md; CLAUDE.md invariants 1, 5,
// 7). Rows hold ids and codes; what Zalo answered stays only while a person decides.
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';
import { enqueue } from '../../../platform/queue/index.js';
import { countPhones } from '../customer-identity.repository.js';
import { globalIdOwner, holdsOtherGlobalId } from '../customer-global-id.js';
import { phoneOwner } from '../zalo-profile-link.js';
import type { FoundEvidence } from './lookup-rules.js';
import { type MatchRow, sameCode } from './match-rules.js';

const tenant = sql`current_setting('app.tenant_id')::uuid`;

export type LookupRun = {
  fileKey: string;
  fileAvailable: boolean;
  accountId: string;
  confirmedBy: string;
  suspended: boolean;
  accountActive: boolean;
};

/** A list whose lookups are running, or undefined. */
export async function lookupRun(tx: Tx, id: string): Promise<LookupRun | undefined> {
  const { rows } = await tx.execute<LookupRun>(sql`SELECT i.file_key AS "fileKey",
      i.file_deleted_at IS NULL AS "fileAvailable", i.lookup_account_id::text AS "accountId",
      i.confirmed_by::text AS "confirmedBy", t.status = 'suspended' AS "suspended",
      a.lifecycle = 'active' AS "accountActive"
    FROM customer_imports i
    JOIN tenants t ON t.id = i.tenant_id
    JOIN channel_accounts a ON a.tenant_id = i.tenant_id AND a.id = i.lookup_account_id
    WHERE i.id = ${id}::uuid AND i.lookup_status = 'running'`);
  return rows[0];
}

/** Locks the creator's segment list: its lookup account, or nothing. */
export async function lockSegmentImport(tx: Tx, id: string, createdBy: string): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT lookup_account_id::text AS id
    FROM customer_imports WHERE id = ${id}::uuid AND created_by = ${createdBy}::uuid
      AND segment_id IS NOT NULL FOR UPDATE`);
  return rows.map((r) => r.id);
}

/** Ties the caller's previewed list to its new segment; its lookups wait for the file match. */
export async function attachSegment(
  tx: Tx,
  id: string,
  input: { segmentId: string; accountId: string },
): Promise<void> {
  await tx.execute(sql`UPDATE customer_imports SET segment_id = ${input.segmentId}::uuid,
      lookup_account_id = ${input.accountId}::uuid, lookup_status = 'waiting', updated_at = now()
    WHERE id = ${id}::uuid AND segment_id IS NULL`);
}

/** After the file match: its `not_found` rows with a phone wait for a lookup. True when any does. */
async function queueLookups(tx: Tx, id: string, withPhone: readonly number[]) {
  const { rows } = await tx.execute(sql`SELECT 1 FROM customer_imports
    WHERE id = ${id}::uuid AND lookup_status = 'waiting'`);
  if (rows.length === 0) return false;
  const queued = await tx.execute(sql`UPDATE customer_import_rows
    SET reason = 'lookup_waiting', updated_at = now()
    WHERE import_id = ${id}::uuid
      AND (reason = 'not_found' OR (reason = 'name_many' AND candidate_ids IS NOT NULL))
      AND row_number = ANY(${sql.param([...withPhone])}::int[])`);
  const any = (queued.rowCount ?? 0) > 0;
  await setLookupStatus(tx, id, any ? 'running' : 'done');
  return any;
}

/** In the transaction that ends the file match: starts the lookups of a segment list. */
export async function startLookups(
  tx: Tx,
  tenantId: string,
  id: string,
  rows: readonly MatchRow[],
): Promise<void> {
  const withPhone = rows.filter((r) => r.phone !== null).map((r) => r.row);
  if (!(await queueLookups(tx, id, withPhone))) return;
  await enqueue(
    tx,
    { tenantId, type: 'customer.import_lookup', version: 1, data: { importId: id } },
    undefined,
    { jobId: uuidv5(`${id}/lookup`, uuidv5.URL) },
  );
}

export async function setLookupStatus(
  tx: Tx,
  id: string,
  status: shared.SegmentUploadLookupStatus,
): Promise<void> {
  await tx.execute(sql`UPDATE customer_imports SET lookup_status = ${status}, updated_at = now()
    WHERE id = ${id}::uuid AND lookup_status IS NOT NULL`);
}

/** No further lookup is possible: the rows still waiting are reported. */
export async function stopLookups(tx: Tx, id: string): Promise<void> {
  await setLookupStatus(tx, id, 'stopped');
  await tx.execute(sql`UPDATE customer_import_rows SET reason = 'lookup_failed', updated_at = now()
    WHERE import_id = ${id}::uuid AND reason = 'lookup_waiting'`);
}

/** The file is deleted: nothing can be looked up or decided any more, and what Zalo answered goes
 * with it. */
export async function forgetOpenRows(tx: Tx, id: string): Promise<void> {
  await tx.execute(sql`UPDATE customer_imports SET lookup_status = 'stopped', updated_at = now()
    WHERE id = ${id}::uuid AND lookup_status IN ('waiting', 'running')`);
  await tx.execute(sql`UPDATE customer_import_rows SET reason = 'lookup_failed', found_uid = NULL,
      found_global_id = NULL, found_name = NULL, updated_at = now()
    WHERE import_id = ${id}::uuid AND reason IN ('lookup_waiting', 'needs_review')`);
}

export async function nextWaitingRow(tx: Tx, id: string): Promise<number | undefined> {
  const { rows } = await tx.execute<{ row: number }>(sql`SELECT row_number AS "row"
    FROM customer_import_rows WHERE import_id = ${id}::uuid AND reason = 'lookup_waiting'
    ORDER BY lookup_attempts, lookup_at NULLS FIRST, row_number LIMIT 1`);
  return rows[0]?.row;
}

/** Takes the account's turn and keeps the file 7 more days, at most 30 since the upload. */
export async function takeTurn(tx: Tx, id: string, row: number): Promise<void> {
  await tx.execute(sql`UPDATE customer_import_rows SET lookup_at = clock_timestamp(), updated_at = now()
    WHERE import_id = ${id}::uuid AND row_number = ${row}`);
  await tx.execute(sql`UPDATE customer_imports SET updated_at = now(), file_expires_at =
      greatest(file_expires_at, least(created_at + interval '720 hours', now() + interval '168 hours'))
    WHERE id = ${id}::uuid`);
}

export type OpenRow = {
  attempts: number;
  hint: string | null;
  uid: string | null;
  globalId: string | null;
  sharedName: boolean;
  /** As many namesakes as are kept: there may be more. */
  manyNames: boolean;
};
/** The row, locked, while it still has this reason. `hint` follows a merge. */
export async function lockRow(
  tx: Tx,
  id: string,
  row: number,
  reason: 'lookup_waiting' | 'needs_review' | 'name_mismatch',
): Promise<OpenRow | undefined> {
  const { rows } = await tx.execute<OpenRow>(sql`SELECT lookup_attempts::int AS "attempts",
      (SELECT COALESCE(c.merged_into_id, c.id)::text FROM customers c WHERE c.id = hint_customer_id)
        AS "hint", found_uid AS "uid", found_global_id AS "globalId",
      candidate_ids IS NOT NULL AS "sharedName",
      COALESCE(cardinality(candidate_ids), 0) >= ${shared.CUSTOMER_MATCH_CANDIDATES_MAX}::int
        AS "manyNames"
    FROM customer_import_rows
    WHERE import_id = ${id}::uuid AND row_number = ${row} AND reason = ${reason} FOR UPDATE`);
  return rows[0];
}

/** The file match of a segment list is over, so a person may decide its name_mismatch rows. */
export async function matchIsOver(tx: Tx, id: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 FROM customer_imports
    WHERE id = ${id}::uuid AND status = 'completed' AND lookup_status <> 'waiting'`);
  return rows.length > 0;
}

/** A person said that this row is not the suggested customer: its phone is looked up like the others.
 * The suggestion stays, so that no answer joins the row to them by itself. The caller holds the import
 * and the row; lookups that ended start again. False, with nothing changed, when the Zalo account that
 * looks phones up is gone. */
export async function lookUpRow(
  tx: Tx,
  tenantId: string,
  id: string,
  row: number,
): Promise<boolean> {
  const active = await tx.execute(sql`SELECT 1 FROM customer_imports i
    JOIN channel_accounts a ON a.tenant_id = i.tenant_id AND a.id = i.lookup_account_id
    WHERE i.id = ${id}::uuid AND a.lifecycle = 'active'`);
  if (active.rows.length === 0) return false;
  await tx.execute(sql`UPDATE customer_import_rows SET reason = 'lookup_waiting', lookup_attempts = 0,
      updated_at = now() WHERE import_id = ${id}::uuid AND row_number = ${row}`);
  const { rows } = await tx.execute(sql`UPDATE customer_imports SET lookup_status = 'running',
      updated_at = now() WHERE id = ${id}::uuid AND lookup_status IN ('done', 'stopped') RETURNING 1`);
  if (rows.length === 0) return true;
  await enqueue(
    tx,
    { tenantId, type: 'customer.import_lookup', version: 1, data: { importId: id } },
    undefined,
    { jobId: uuidv5(`${id}/lookup/${row}`, uuidv5.URL) },
  );
  return true;
}

export async function countAttempt(tx: Tx, id: string, row: number): Promise<void> {
  await tx.execute(sql`UPDATE customer_import_rows SET lookup_attempts = lookup_attempts + 1,
      updated_at = now() WHERE import_id = ${id}::uuid AND row_number = ${row}`);
}

export async function markReason(
  tx: Tx,
  id: string,
  row: number,
  reason: 'zalo_not_found' | 'lookup_failed',
): Promise<void> {
  await tx.execute(sql`UPDATE customer_import_rows SET reason = ${reason}, updated_at = now()
    WHERE import_id = ${id}::uuid AND row_number = ${row}`);
}

export async function markReview(
  tx: Tx,
  id: string,
  row: number,
  found: { hint: string | null; uid: string; globalId: string | null; name: string | null },
): Promise<void> {
  await tx.execute(sql`UPDATE customer_import_rows SET reason = 'needs_review',
      hint_customer_id = ${found.hint}::uuid, found_uid = ${found.uid},
      found_global_id = ${found.globalId}, found_name = ${found.name}, updated_at = now()
    WHERE import_id = ${id}::uuid AND row_number = ${row}`);
}

/** The row has its customer; what Zalo answered is forgotten. applyRow then fills and stamps it. */
export async function markResolved(
  tx: Tx,
  id: string,
  row: number,
  matchedBy: 'zalo_id' | 'zalo_name' | 'staff' | 'created',
  customerId: string,
): Promise<void> {
  await tx.execute(sql`UPDATE customer_import_rows SET outcome = 'matched', matched_by = ${matchedBy},
      reason = NULL, customer_id = ${customerId}::uuid, hint_customer_id = NULL, found_uid = NULL,
      found_global_id = NULL, found_name = NULL, updated_at = now()
    WHERE import_id = ${id}::uuid AND row_number = ${row}`);
}

export async function uidOwner(tx: Tx, accountId: string, uid: string): Promise<string | null> {
  const { rows } = await tx.execute<{
    id: string;
  }>(sql`SELECT COALESCE(c.merged_into_id, c.id)::text AS id
    FROM customer_identities i JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id
    WHERE i.kind = 'zalo_uid' AND i.channel_account_id = ${accountId}::uuid AND i.value = ${uid}`);
  return rows[0]?.id ?? null;
}

export async function isMerged(tx: Tx, id: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 FROM customers
    WHERE id = ${id}::uuid AND merged_into_id IS NOT NULL`);
  return rows.length > 0;
}

/** The account's own Zalo: nobody to message. */
export async function isSelf(tx: Tx, accountId: string, uid: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 FROM channel_accounts
    WHERE id = ${accountId}::uuid AND self_uid = ${uid}`);
  return rows.length > 0;
}

/** `c` holds no globalId, or none was found to compare: with both known they are other people. */
const noOtherGlobalSql = (globalId: ReturnType<typeof sql>) => sql`(${globalId}::text IS NULL
  OR NOT EXISTS (SELECT 1 FROM customer_global_ids g JOIN customers m
      ON m.tenant_id = g.tenant_id AND m.id = g.customer_id
    WHERE (m.id = c.id OR m.merged_into_id = c.id) AND g.global_id <> ${globalId}::text))`;

/** `c` (a live customer) has this Zalo name, on the profile or as last synced from a friend list, and no id that would tell them apart. */
const namesakeSql = (
  name: ReturnType<typeof sql>,
  account: ReturnType<typeof sql>,
  globalId: ReturnType<typeof sql>,
) => sql`
  c.merged_into_id IS NULL AND (c.display_name = ${name} OR c.id IN (
    SELECT COALESCE(m.merged_into_id, m.id) FROM channel_contacts u
      LEFT JOIN customer_identities i ON i.tenant_id = u.tenant_id AND i.kind = 'zalo_uid'
        AND i.channel_account_id = u.channel_account_id AND i.value = u.external_id
      JOIN customers m ON m.tenant_id = u.tenant_id AND m.id = COALESCE(i.customer_id, u.customer_id)
    WHERE u.kind = 'user' AND u.display_name = ${name}))
  AND ${noOtherGlobalSql(globalId)}
  AND NOT EXISTS (SELECT 1 FROM customer_identities i JOIN customers m
      ON m.tenant_id = i.tenant_id AND m.id = i.customer_id
    WHERE (m.id = c.id OR m.merged_into_id = c.id)
      AND i.kind = 'zalo_uid' AND i.channel_account_id = ${account})`;

async function namesakes(
  tx: Tx,
  accountId: string,
  name: string,
  globalId: string | null,
): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT c.id::text AS id FROM customers c
    WHERE ${namesakeSql(sql`${name}`, sql`${accountId}::uuid`, sql`${globalId}`)} ORDER BY c.id LIMIT 2`);
  return rows.map((r) => r.id);
}

/** Read under the globalId and phone locks. */
export async function foundEvidence(
  tx: Tx,
  input: {
    importId: string;
    row: MatchRow;
    accountId: string;
    bidx: Buffer;
    uid: string;
    globalId: string | null;
    name: string | null;
    sharedName: boolean;
  },
): Promise<FoundEvidence> {
  const { importId, row, accountId, globalId, name } = input;
  const byGlobal = globalId === null ? null : await globalIdOwner(tx, globalId);
  const byUid = await uidOwner(tx, accountId, input.uid);
  const byPhone = await phoneOwner(tx, input.bidx);
  const same = name === null ? [] : await namesakes(tx, accountId, name, globalId);
  const conflicting = new Set<string>();
  for (const id of new Set([byGlobal, byUid, ...same])) {
    if (id === null) continue;
    const { rows } = await tx.execute<{ code: string | null; claimed: boolean }>(sql`SELECT
        c.customer_code AS "code", EXISTS (SELECT 1 FROM customer_import_rows r
          JOIN customers m ON m.tenant_id = r.tenant_id AND m.id = r.customer_id
          WHERE r.import_id = ${importId}::uuid AND (m.id = c.id OR m.merged_into_id = c.id))
          AS "claimed"
      FROM customers c WHERE c.id = ${id}::uuid`);
    const found = rows[0];
    const otherCode = row.code !== null && found?.code != null && !sameCode(found.code, row.code);
    if (
      found === undefined ||
      found.claimed ||
      otherCode ||
      // They have a globalId and the answer has none: maybe the same person, maybe not.
      (globalId === null && id !== byUid && (await holdsOtherGlobalId(tx, id, ''))) ||
      (byPhone !== id && (await countPhones(tx, id)) > 0)
    )
      conflicting.add(id);
  }
  return {
    globalOwner: byGlobal,
    uidOwner: byUid,
    phoneOwner: byPhone,
    uidOwnerOtherGlobal:
      byUid !== null && globalId !== null && (await holdsOtherGlobalId(tx, byUid, globalId)),
    named: name !== null,
    sharedName: input.sharedName,
    namesakes: same,
    conflicting,
  };
}

/** The customer's stored Zalo name differs from the one just returned. */
export async function zaloRenamed(tx: Tx, id: string, name: string | null): Promise<boolean> {
  if (name === null) return false;
  const { rows } = await tx.execute(sql`SELECT 1 FROM customers
    WHERE id = ${id}::uuid AND display_name IS NOT NULL AND display_name <> ${name}`);
  return rows.length > 0;
}

/** A bare customer of the list; applyRow then fills it like any matched one. No domain event: a list
 * never starts a "new customer" campaign. */
export async function insertListedCustomer(tx: Tx, zaloName: string | null): Promise<string> {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, display_name)
    VALUES (${id}::uuid, ${tenant}, 'import', ${zaloName})`);
  return id;
}

export type ReviewRow = {
  row: number;
  zaloName: string | null;
  candidates: shared.CustomerMatchCandidate[];
};
/** For needs_review rows: the Zalo name found and who it may be: the owners of the ids found and the
 * hint, or without any of them those of the file's name and the namesakes. For name_mismatch rows of a
 * segment list: the customer with that code or phone (the hint). */
export async function reviewRows(
  tx: Tx,
  id: string,
  rowNumbers: readonly number[],
): Promise<Map<number, ReviewRow>> {
  if (rowNumbers.length === 0) return new Map();
  const { rows } = await tx.execute<ReviewRow>(sql`SELECT r.row_number AS "row",
      r.found_name AS "zaloName", COALESCE((SELECT jsonb_agg(jsonb_build_object('id', p.id,
        'alias', p.nickname, 'fullName', p.full_name, 'zaloName', p.display_name,
        'code', p.customer_code)
        ORDER BY (p.display_name = r.found_name) DESC NULLS LAST, p.id)
      FROM (SELECT c.* FROM customers c
        WHERE c.id = ANY(o.ids) OR (cardinality(o.ids) = 0
            AND (c.id IN (SELECT COALESCE(h.merged_into_id, h.id) FROM customers h
                WHERE h.id = ANY(r.candidate_ids)) AND ${noOtherGlobalSql(sql`r.found_global_id`)}
              OR (${namesakeSql(sql`r.found_name`, sql`i0.lookup_account_id`, sql`r.found_global_id`)})))
        ORDER BY (c.display_name = r.found_name) DESC NULLS LAST, c.id
        LIMIT ${sql.raw(String(shared.CUSTOMER_MATCH_CANDIDATES_MAX))}) p), '[]'::jsonb) AS "candidates"
    FROM customer_import_rows r
    JOIN customer_imports i0 ON i0.tenant_id = r.tenant_id AND i0.id = r.import_id
    CROSS JOIN LATERAL (SELECT ARRAY(SELECT COALESCE(h.merged_into_id, h.id) FROM customers h
      WHERE h.id = r.hint_customer_id
        OR h.id IN (SELECT g.customer_id FROM customer_global_ids g WHERE g.global_id = r.found_global_id)
        OR h.id IN (SELECT i.customer_id FROM customer_identities i WHERE i.kind = 'zalo_uid'
          AND i.channel_account_id = i0.lookup_account_id AND i.value = r.found_uid)) AS ids) o
    WHERE r.import_id = ${id}::uuid AND (r.reason = 'needs_review'
        OR (r.reason = 'name_mismatch' AND i0.segment_id IS NOT NULL))
      AND r.row_number = ANY(${sql.param([...rowNumbers])}::int[])`);
  return new Map(rows.map((r) => [r.row, r]));
}
