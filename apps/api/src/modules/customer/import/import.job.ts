// S7-14d; US-CUS-12; CLAUDE.md invariants 1, 2, 7, 8. Each batch is a separate tenant transaction:
// re-read DB permissions, rebuild branch/tag lookups, and advance processed_rows with its writes.
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { type Tx } from '../../../platform/db/index.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import {
  classify,
  JobError,
  type JobHandlers,
  type JobRunner,
} from '../../../platform/queue/index.js';
import type { ImportStorage } from '../../../platform/storage/import-storage.js';
import { XlsxError } from '../../../platform/xlsx/errors.js';
import { readXlsx, type XlsxRow } from '../../../platform/xlsx/read.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { phoneBlindIndex } from '../customer-write.service.js';
import { insertPhoneIdentity, isPhoneTaken } from '../customer-write.repository.js';
import { scopeIn } from '../customer.service.js';
import { buildNameMap, planImport, type ImportRowResult } from './import-rows.js';
import * as repo from './import.repository.js';

type RunnerJob = Parameters<JobRunner['run']>[1];
type ImportStorageReader = Pick<ImportStorage, 'getObject'>;
type ImportRowError = { row: number; code: shared.CustomerImportRowError };
const BATCH_SIZE = 100;
const ERROR_LIMIT = 500;
const audit = new AuditWriter();

async function inRowSavepoint<T>(tx: Tx, fn: (savepoint: Tx) => Promise<T>): Promise<T> {
  await tx.execute(sql.raw('SAVEPOINT customer_import_row'));
  let result: T;
  try {
    result = await fn(tx);
  } catch (error) {
    await tx.execute(sql.raw('ROLLBACK TO SAVEPOINT customer_import_row'));
    await tx.execute(sql.raw('RELEASE SAVEPOINT customer_import_row'));
    throw error;
  }
  await tx.execute(sql.raw('RELEASE SAVEPOINT customer_import_row'));
  return result;
}

async function finish(
  tx: Tx,
  id: string,
  row: repo.RunningImport,
  status: 'completed' | 'failed',
  failureCode?: string,
): Promise<void> {
  await repo.finishImport(tx, id, status, failureCode);
  await audit.record(tx, {
    action: 'customer.imported',
    actor: { kind: 'user', id: row.confirmedBy },
    objectId: id,
    after: {
      status,
      created: row.created,
      duplicate: row.duplicate,
      invalid: row.invalid,
    },
  });
}

function addError(
  errors: ImportRowError[],
  row: number,
  code: shared.CustomerImportRowError,
): void {
  if (errors.length >= ERROR_LIMIT || errors.some((item) => item.row === row)) return;
  errors.push({ row, code });
}

function duplicateCode(result: Extract<ImportRowResult, { ok: false }>): boolean {
  return result.code === 'phone_duplicate_file';
}

async function failRunningImport(
  job: RunnerJob,
  id: string,
  code: 'file_unreadable' | 'permission_revoked' | 'job_failed',
): Promise<void> {
  await job.inTenant(async (tx) => {
    const row = await repo.lockForRun(tx, id);
    if (row === undefined || row.status !== 'running') return;
    await finish(tx, id, row, 'failed', code);
  });
}

async function runImport(
  id: string,
  job: RunnerJob,
  storage: ImportStorageReader,
  crypto: CryptoService,
): Promise<void> {
  const initial = await job.inTenant((tx) => repo.lockForRun(tx, id));
  if (initial === undefined || initial.status !== 'running') return;

  const bytes = await storage.getObject(job.tenantId, initial.fileKey);
  if (bytes === undefined) return failRunningImport(job, id, 'file_unreadable');
  let rows: XlsxRow[];
  try {
    ({ rows } = await readXlsx(bytes, { headers: shared.CUSTOMER_IMPORT_HEADERS }));
  } catch (error) {
    if (error instanceof XlsxError) return failRunningImport(job, id, 'file_unreadable');
    throw error;
  }

  while (true) {
    const hasMore = await job.inTenant(async (tx) => {
      const current = await repo.lockForRun(tx, id);
      if (current === undefined || current.status !== 'running') return false;

      const start = current.processedRows;
      if (start >= rows.length) {
        await finish(tx, id, current, 'completed');
        return false;
      }

      const loaded = await loadEffectivePermissions(tx, current.confirmedBy);
      const scope = loaded === undefined ? undefined : scopeIn(loaded.effective, 'customer.import');
      if (
        scope === undefined ||
        (!scope.all && !current.branchIds.every((branchId) => scope.branchIds.includes(branchId)))
      ) {
        await finish(tx, id, current, 'failed', 'permission_revoked');
        return false;
      }

      const context = {
        branchesByName: buildNameMap(await repo.importBranches(tx, scope, current.branchIds)),
        tagsByName: buildNameMap(await repo.activeTags(tx)),
        today: await repo.localToday(tx),
      };
      // Re-plan the whole file so file-order duplicate claims before `start` remain deterministic.
      const plan = planImport(rows, context);
      const batch = plan.entries.slice(start, start + BATCH_SIZE);
      const indexes = new Map<number, Buffer>();
      for (const entry of batch) {
        if (!entry.result.ok || entry.result.value.e164 === null) continue;
        indexes.set(
          entry.row,
          await phoneBlindIndex(crypto, tx, job.tenantId, entry.result.value.e164),
        );
      }
      const known = await repo.existingPhones(tx, [...indexes.values()]);
      const errors = current.errors.slice(0, ERROR_LIMIT) as ImportRowError[];
      let created = 0;
      let duplicate = 0;
      let invalid = 0;

      for (const entry of batch) {
        const result = entry.result;
        if (!result.ok) {
          if (duplicateCode(result)) duplicate += 1;
          else invalid += 1;
          addError(errors, entry.row, result.code);
          continue;
        }

        const phoneIndex = indexes.get(entry.row);
        if (phoneIndex !== undefined && known.has(phoneIndex.toString('hex'))) {
          duplicate += 1;
          addError(errors, entry.row, 'phone_exists');
          continue;
        }

        const customerId = await inRowSavepoint(tx, async (sp) => {
          const customerId = await repo.insertImportedCustomer(sp, {
            fullName: result.value.fullName,
            primaryBranchId: result.value.branchId,
            gender: result.value.gender,
            birthDate: result.value.birthDate,
          });
          if (result.value.e164 !== null && phoneIndex !== undefined)
            await insertPhoneIdentity(sp, {
              customerId,
              e164: result.value.e164,
              bidx: phoneIndex,
            });
          for (const tagId of result.value.tagIds)
            await repo.insertImportedTag(sp, customerId, tagId, current.confirmedBy);
          return customerId;
        }).catch((error: unknown) => {
          if (isPhoneTaken(error)) return undefined;
          throw error;
        });
        if (customerId === undefined) {
          duplicate += 1;
          addError(errors, entry.row, 'phone_exists');
        } else created += 1;
      }

      const next = start + batch.length;
      const totals = {
        processedRows: next,
        created: current.created + created,
        duplicate: current.duplicate + duplicate,
        invalid: current.invalid + invalid,
      };
      await repo.updateImportProgress(tx, id, {
        processedRows: next,
        created: totals.created,
        duplicate: totals.duplicate,
        invalid: totals.invalid,
        errors,
      });
      if (next >= rows.length) {
        await finish(tx, id, { ...current, ...totals }, 'completed');
        return false;
      }
      return true;
    });
    if (!hasMore) return;
  }
}

/** Factory for the maintenance worker: it shares that worker's configured storage and crypto. */
export const CUSTOMER_IMPORT_HANDLERS = (
  storage: ImportStorageReader,
  crypto: CryptoService,
): JobHandlers => {
  const runner: JobRunner = {
    async run(data, job) {
      const id = String(data.importId);
      try {
        await runImport(id, job, storage, crypto);
      } catch (error) {
        // A failure that BullMQ will not retry (final attempt, permanent or non-retryable
        // classification) must not leave the import `running`: it would block every later confirm.
        if (job.finalAttempt === true || !(classify(error) instanceof JobError)) {
          await failRunningImport(job, id, 'job_failed').catch(() => undefined);
        }
        throw error;
      }
    },
  };
  return { 'customer.import': { 1: runner } };
};
