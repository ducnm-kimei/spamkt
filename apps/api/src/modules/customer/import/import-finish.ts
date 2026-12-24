// S7-14d and the match import: how a run ends, with its audit in the same transaction. Counts only.
import type { Tx } from '../../../platform/db/index.js';
import type { JobRunner } from '../../../platform/queue/index.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import * as repo from './import.repository.js';
import { countRows } from './match-import.repository.js';

type RunnerJob = Parameters<JobRunner['run']>[1];
type Finished = Pick<repo.RunningImport, 'kind' | 'created' | 'duplicate' | 'invalid'> & {
  confirmedBy: string;
};
export type ImportFailure = 'file_unreadable' | 'permission_revoked' | 'job_failed';
const audit = new AuditWriter();

export async function recordImported(
  tx: Tx,
  id: string,
  row: Finished,
  status: 'completed' | 'failed',
): Promise<void> {
  const actor = { kind: 'user' as const, id: row.confirmedBy };
  if (row.kind === 'match') {
    const { applied, unmatched } = await countRows(tx, id);
    return void (await audit.record(tx, {
      action: 'customer.match_imported',
      actor,
      objectId: id,
      after: { status, matched: applied, unmatched },
    }));
  }
  await audit.record(tx, {
    action: 'customer.imported',
    actor,
    objectId: id,
    after: { status, created: row.created, duplicate: row.duplicate, invalid: row.invalid },
  });
}

export async function finish(
  tx: Tx,
  id: string,
  row: Finished,
  status: 'completed' | 'failed',
  failureCode?: string,
): Promise<void> {
  await repo.finishImport(tx, id, status, failureCode);
  await recordImported(tx, id, row, status);
}

export async function failRunningImport(
  job: RunnerJob,
  id: string,
  code: ImportFailure,
): Promise<void> {
  await job.inTenant(async (tx) => {
    const row = await repo.lockForRun(tx, id);
    if (row === undefined || row.status !== 'running') return;
    await finish(tx, id, row, 'failed', code);
  });
}
