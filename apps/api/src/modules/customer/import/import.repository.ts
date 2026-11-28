// S7-14c; US-CUS-12; permissions.md §7.8 item 2; CLAUDE.md invariants 1, 2, 7. Reads and writes of
// the customer import preview inside the caller's withTenant (RLS underneath, never opens one).
// Explicit SQL naming only granted columns (customer_imports INSERT, and its UPDATE columns:
// migration 0073). No query returns a phone, name or file cell: only ids, names of the tenant's own
// branches and tags (for the in-memory lookup), counts and blind-index matches.
import type { Scope } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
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
): Promise<Array<{ id: string; name: string }>> {
  const { rows } = await tx.execute<{ id: string; name: string }>(sql`SELECT id::text AS "id", name
    FROM branches
    WHERE status = 'active' AND (${scope.all}::boolean
      OR id = ANY(${sql.param([...scope.branchIds])}::uuid[]))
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

export interface PurgeRow {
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
    status: PurgeRow['status'];
    fileKey: string;
    expiresMs: string;
    fileDeleted: boolean;
    confirmedBy: string | null;
    created: number;
    duplicate: number;
    invalid: number;
  }>(sql`SELECT status, file_key AS "fileKey",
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
