// S7-14c; US-CUS-12; erd.md decision 53; CLAUDE.md invariants 1, 8. customer.file_purge v1: deletes
// the stored file of a customer import once its file_expires_at has passed, then marks the row
// (`previewed` → `expired`; `running` → `failed`/`file_expired` with its customer.imported audit in
// the same transaction; `completed`/`failed` keep their status). The job envelope's tenant scopes
// every read (RLS): an id of another tenant is simply absent. Idempotent: a row already marked is
// left alone, and the object delete tolerates a missing object.
import type { JobHandlers, JobRunner } from '../../platform/queue/index.js';
import type { ImportStorage } from '../../platform/storage/import-storage.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { purgePackageImport } from '../booking/service-packages/package-import.service.js';
import { purgeProductImport } from '../inventory/import/product-import-purge.js';
import { lockForPurge, markFileDeleted } from './import/import.repository.js';

type RunnerJob = Parameters<JobRunner['run']>[1];
/** What the purge needs of the import storage. */
export type FilePurgeStorage = Pick<ImportStorage, 'deleteObject'>;

const audit = new AuditWriter();

export async function purgeImport(
  id: string,
  job: RunnerJob,
  storage: FilePurgeStorage,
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
    await markFileDeleted(tx, id, locked.status);
    if (locked.status === 'running' && locked.confirmedBy !== null)
      await audit.record(tx, {
        action: 'customer.imported',
        actor: { kind: 'user', id: locked.confirmedBy },
        objectId: id,
        after: {
          status: 'failed',
          created: locked.created,
          duplicate: locked.duplicate,
          invalid: locked.invalid,
        },
      });
  });
}

/** customer.file_purge handlers over `storage` (the worker builds it from its config). */
export function createFilePurgeHandlers(
  storage: FilePurgeStorage,
  exportPurge?: JobRunner,
): JobHandlers {
  const runner: JobRunner = {
    async run(data, job) {
      const id = String(data.id);
      if (data.kind === 'import') return purgeImport(id, job, storage);
      if (data.kind === 'package_import') return purgePackageImport(id, job, storage);
      if (data.kind === 'product_import') return purgeProductImport(id, job, storage);
      if (data.kind === 'export' && exportPurge) return exportPurge.run(data, job);
      // Keep unknown or unavailable variants durable instead of completing them silently.
      await job.delay(30 * 60_000);
    },
  };
  return { 'customer.file_purge': { 1: runner } };
}
