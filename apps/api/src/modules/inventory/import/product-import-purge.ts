// S25-04b; erd.md decision 95; CLAUDE.md invariants 1, 8. customer.file_purge kind `product_import`:
// deletes the stored xlsx once file_expires_at has passed, then marks the row (`previewed` →
// `expired`; `completed` keeps its status). The job envelope's tenant scopes every read (RLS): an id
// of another tenant is simply absent. Idempotent: a marked row is left alone and a missing object is
// tolerated. Only the row id and the file key are touched; no cell text is read or logged.
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import type { JobRunner } from '../../../platform/queue/index.js';
import type { ImportStorage } from '../../../platform/storage/import-storage.js';

type PurgeRow = { status: string; fileKey: string; fileDeleted: boolean; fileExpiresAt: Date };

/** The row locked for the purge (FOR UPDATE), or undefined (absent or another tenant). */
async function lockForPurge(tx: Tx, id: string): Promise<PurgeRow | undefined> {
  const { rows } = await tx.execute<Omit<PurgeRow, 'fileExpiresAt'> & { expiresMs: string }>(
    sql`SELECT status, file_key AS "fileKey",
      (extract(epoch FROM file_expires_at) * 1000)::bigint::text AS "expiresMs",
      file_deleted_at IS NOT NULL AS "fileDeleted"
    FROM product_imports WHERE id = ${id}::uuid FOR UPDATE`,
  );
  const row = rows[0];
  return row && { ...row, fileExpiresAt: new Date(Number(row.expiresMs)) };
}

export async function purgeProductImport(
  id: string,
  job: Parameters<JobRunner['run']>[1],
  storage: Pick<ImportStorage, 'deleteObject'>,
  now: () => number = Date.now,
): Promise<void> {
  const row = await job.inTenant((tx) => lockForPurge(tx, id));
  if (row === undefined || row.fileDeleted) return;
  const wait = row.fileExpiresAt.getTime() - now();
  if (wait > 0) return void (await job.delay(wait + 1000));
  // Outside the transaction: a slow store never holds the row lock. Deleted before the row is
  // marked, so a failure leaves the row unmarked and the retry deletes again.
  await storage.deleteObject(job.tenantId, row.fileKey);
  await job.inTenant(async (tx) => {
    const locked = await lockForPurge(tx, id);
    if (locked === undefined || locked.fileDeleted) return;
    const next = locked.status === 'previewed' ? sql`, status = 'expired'` : sql``;
    await tx.execute(sql`UPDATE product_imports
      SET file_deleted_at = now(), version = version + 1, updated_at = now()${next}
      WHERE id = ${id}::uuid AND file_deleted_at IS NULL`);
  });
}
