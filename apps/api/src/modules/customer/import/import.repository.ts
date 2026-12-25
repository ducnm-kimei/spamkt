// S7-14c; US-CUS-12; permissions.md §7.8 item 2; CLAUDE.md invariants 1, 2, 7. Reads and writes of
// the customer import preview inside the caller's withTenant (RLS underneath, never opens one).
// Explicit SQL naming only granted columns (customer_imports INSERT, and its UPDATE columns:
// migration 0073). No query returns a phone, name or file cell: only ids, names of the tenant's own
// branches and tags (for the in-memory lookup), counts and blind-index matches.
import type { CustomerImportStatus, Scope } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';

/** Previews of this tenant created since local midnight (Asia/Ho_Chi_Minh), any status. */
export async function countPreviewsToday(tx: Tx): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS "n"
    FROM customer_imports
    WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh')
      AT TIME ZONE 'Asia/Ho_Chi_Minh')`);
  return rows[0]?.n ?? 0;
}

/** Today in Asia/Ho_Chi_Minh, YYYY-MM-DD, on the database clock. */
export async function localToday(tx: Tx): Promise<string> {
  const { rows } = await tx.execute<{ d: string }>(
    sql`SELECT to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS "d"`,
  );
  return rows[0]!.d;
}

/**
 * Active branches the import scope covers: every one with `all`, else exactly the scope's branch
 * ids. Unlike branchCoveredForCreate there is no `assigned` branch (customer.import has none).
 */
export async function importBranches(
  tx: Tx,
  scope: Scope,
  branchIds?: readonly string[],
): Promise<Array<{ id: string; name: string }>> {
  const { rows } = await tx.execute<{ id: string; name: string }>(sql`SELECT id::text AS "id", name
    FROM branches
    WHERE status = 'active' AND (${scope.all}::boolean
      OR id = ANY(${sql.param([...scope.branchIds])}::uuid[]))
      AND (${branchIds === undefined ? sql`true` : sql`id = ANY(${sql.param([...branchIds])}::uuid[])`})
    ORDER BY id`);
  return rows;
}

/** Non-archived tags of the tenant. */
export async function activeTags(tx: Tx): Promise<Array<{ id: string; name: string }>> {
  const { rows } = await tx.execute<{ id: string; name: string }>(sql`SELECT id::text AS "id", name
    FROM customer_tag_defs WHERE archived_at IS NULL ORDER BY id`);
  return rows;
}

/** The blind indexes (hex) among `bidx` that already belong to a phone identity of this tenant. */
export async function existingPhones(tx: Tx, bidx: readonly Buffer[]): Promise<Set<string>> {
  if (bidx.length === 0) return new Set();
  const { rows } = await tx.execute<{ h: string }>(sql`SELECT DISTINCT
      encode(value_bidx, 'hex') AS "h"
    FROM customer_identities
    WHERE kind = 'phone' AND value_bidx = ANY(${sql.param([...bidx])}::bytea[])`);
  return new Set(rows.map((row) => row.h));
}

export interface PreviewRow {
  id: string;
  createdBy: string;
  fileKey: string;
  fileBytes: number;
  rowCount: number;
  branchIds: string[];
  valid: number;
  duplicate: number;
  invalid: number;
  errors: Array<{ row: number; code: string }>;
}

/** Writes the `previewed` row; its file expires 7 days (168 hours) after creation. */
export async function insertPreview(tx: Tx, row: PreviewRow): Promise<{ fileExpiresAt: string }> {
  const { rows } = await tx.execute<{ at: string }>(sql`INSERT INTO customer_imports (id,
      tenant_id, created_by, status, file_key, file_bytes, row_count, branch_ids, preview_valid,
      preview_duplicate, preview_invalid, errors, file_expires_at)
    VALUES (${row.id}::uuid, current_setting('app.tenant_id')::uuid, ${row.createdBy}::uuid,
      'previewed', ${row.fileKey}, ${row.fileBytes}, ${row.rowCount},
      ${sql.param(row.branchIds)}::uuid[], ${row.valid}, ${row.duplicate}, ${row.invalid},
      ${JSON.stringify(row.errors)}::jsonb, now() + interval '168 hours')
    RETURNING to_char(file_expires_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "at"`);
  return { fileExpiresAt: rows[0]!.at };
}

export type ImportStatusRow = CustomerImportStatus;

/** Status is visible only to its creator (the tenant itself is already RLS-scoped). */
export async function statusOf(
  tx: Tx,
  id: string,
  createdBy: string,
): Promise<ImportStatusRow | undefined> {
  const { rows } = await tx.execute<ImportStatusRow>(sql`SELECT id::text AS "id", status,
      row_count AS "rowCount",
      jsonb_build_object('valid', preview_valid, 'duplicate', preview_duplicate,
        'invalid', preview_invalid) AS "preview",
      processed_rows AS "processedRows", created_count AS "created",
      duplicate_count AS "duplicate", invalid_count AS "invalid", errors,
      failure_code AS "failureCode",
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      to_char(confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "confirmedAt",
      to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "completedAt",
      to_char(file_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "fileExpiresAt"
    FROM customer_imports
    WHERE id = ${id}::uuid AND created_by = ${createdBy}::uuid AND kind = 'create'`);
  return rows[0];
}

export type ImportKind = 'create' | 'match';
export type ConfirmRow = {
  status: PurgeRow['status'];
  branchIds: string[];
  expired: boolean;
};

/** The creator's import row locked before confirmation, or undefined if absent. */
export async function lockForConfirm(
  tx: Tx,
  id: string,
  createdBy: string,
  kind: ImportKind,
): Promise<ConfirmRow | undefined> {
  const { rows } =
    await tx.execute<ConfirmRow>(sql`SELECT status, branch_ids::text[] AS "branchIds",
      (status = 'expired' OR file_expires_at <= now()) AS "expired"
    FROM customer_imports
    WHERE id = ${id}::uuid AND created_by = ${createdBy}::uuid AND kind = ${kind}
    FOR UPDATE`);
  return rows[0];
}

/** Number of confirmations for this tenant since local midnight (Asia/Ho_Chi_Minh). */
export async function countConfirmationsToday(tx: Tx): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS "n"
    FROM customer_imports
    WHERE confirmed_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh')
      AT TIME ZONE 'Asia/Ho_Chi_Minh')`);
  return rows[0]?.n ?? 0;
}

/** Starts the row while its creator lock is held. */
export async function confirmImport(tx: Tx, id: string, userId: string): Promise<void> {
  await tx.execute(sql`UPDATE customer_imports
    SET status = 'running', confirmed_by = ${userId}::uuid, confirmed_at = now(), errors = '[]'::jsonb,
        version = version + 1, updated_at = now()
    WHERE id = ${id}::uuid`);
}

export type RunningImport = {
  kind: ImportKind;
  status: PurgeRow['status'];
  fileKey: string;
  rowCount: number;
  processedRows: number;
  branchIds: string[];
  confirmedBy: string;
  created: number;
  duplicate: number;
  invalid: number;
  errors: Array<{ row: number; code: string }>;
};

/** Running import state, locked for one independently committed batch. */
export async function lockForRun(tx: Tx, id: string): Promise<RunningImport | undefined> {
  const { rows } = await tx.execute<RunningImport>(sql`SELECT kind, status, file_key AS "fileKey",
      row_count AS "rowCount", processed_rows AS "processedRows",
      branch_ids::text[] AS "branchIds", confirmed_by::text AS "confirmedBy",
      created_count AS "created", duplicate_count AS "duplicate", invalid_count AS "invalid", errors
    FROM customer_imports WHERE id = ${id}::uuid FOR UPDATE`);
  return rows[0];
}

export async function insertImportedCustomer(
  tx: Tx,
  row: {
    fullName: string;
    gender: 'male' | 'female' | 'other' | 'unknown';
    birthDate: string | null;
  },
): Promise<string> {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name, gender,
      birth_date)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, 'import', ${row.fullName},
      ${row.gender}, ${row.birthDate}::date)`);
  return id;
}

export async function insertImportedTag(
  tx: Tx,
  customerId: string,
  tagId: string,
  createdBy: string,
): Promise<void> {
  await tx.execute(sql`INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
    VALUES (current_setting('app.tenant_id')::uuid, ${customerId}::uuid, ${tagId}::uuid,
      ${createdBy}::uuid)`);
}

/** Persist the post-batch totals/errors with the row lock held, alongside the batch's inserts. */
export async function updateImportProgress(
  tx: Tx,
  id: string,
  progress: {
    processedRows: number;
    created: number;
    duplicate: number;
    invalid: number;
    errors: Array<{ row: number; code: string }>;
  },
): Promise<void> {
  await tx.execute(sql`UPDATE customer_imports
    SET processed_rows = ${progress.processedRows},
        created_count = ${progress.created},
        duplicate_count = ${progress.duplicate},
        invalid_count = ${progress.invalid},
        errors = ${JSON.stringify(progress.errors)}::jsonb,
        version = version + 1, updated_at = now()
    WHERE id = ${id}::uuid`);
}

export async function finishImport(
  tx: Tx,
  id: string,
  status: 'completed' | 'failed',
  failureCode?: string,
): Promise<void> {
  await tx.execute(sql`UPDATE customer_imports SET status = ${status},
      failure_code = ${failureCode ?? null}, completed_at = now(), version = version + 1,
      lookup_status = CASE WHEN ${status} = 'failed' AND lookup_status IS NOT NULL THEN 'stopped'
        ELSE lookup_status END,
      updated_at = now()
    WHERE id = ${id}::uuid`);
}

export interface PurgeRow {
  kind: ImportKind;
  status: 'previewed' | 'running' | 'completed' | 'failed' | 'expired';
  fileKey: string;
  fileExpiresAt: Date;
  fileDeleted: boolean;
  confirmedBy: string | null;
  created: number;
  duplicate: number;
  invalid: number;
}

/** The import row locked for the purge (FOR UPDATE), or undefined (absent or another tenant). */
export async function lockForPurge(tx: Tx, id: string): Promise<PurgeRow | undefined> {
  const { rows } = await tx.execute<{
    kind: ImportKind;
    status: PurgeRow['status'];
    fileKey: string;
    expiresMs: string;
    fileDeleted: boolean;
    confirmedBy: string | null;
    created: number;
    duplicate: number;
    invalid: number;
  }>(sql`SELECT kind, status, file_key AS "fileKey",
      (extract(epoch FROM file_expires_at) * 1000)::bigint::text AS "expiresMs",
      file_deleted_at IS NOT NULL AS "fileDeleted", confirmed_by::text AS "confirmedBy",
      created_count AS "created", duplicate_count AS "duplicate", invalid_count AS "invalid"
    FROM customer_imports WHERE id = ${id}::uuid FOR UPDATE`);
  const row = rows[0];
  if (row === undefined) return undefined;
  const { expiresMs, ...rest } = row;
  return { ...rest, fileExpiresAt: new Date(Number(expiresMs)) };
}

/**
 * Marks the stored file deleted: `previewed` becomes `expired`, `running` becomes `failed` with
 * `file_expired`, `completed`/`failed` keep their status.
 */
export async function markFileDeleted(tx: Tx, id: string, status: PurgeRow['status']) {
  const next =
    status === 'previewed'
      ? sql`, status = 'expired'`
      : status === 'running'
        ? sql`, status = 'failed', failure_code = 'file_expired', completed_at = now()`
        : sql``;
  await tx.execute(sql`UPDATE customer_imports
    SET file_deleted_at = now(), version = version + 1, updated_at = now()${next}
    WHERE id = ${id}::uuid AND file_deleted_at IS NULL`);
}
