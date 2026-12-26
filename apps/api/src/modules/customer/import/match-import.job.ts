// Match import, the confirmed run (customer-import-match-spec.md §5, §7; Q-66; CLAUDE.md invariants
// 1, 2, 7, 8). The whole file is decided again when the run starts, before any lock. Each batch is
// then one short tenant transaction: permissions re-read, customers locked and compared with that
// decision, empty fields filled, audited, and processed_rows advanced. A row whose evidence changed
// since the preview is reported (`changed`), never matched to someone else.
import { isDeepStrictEqual } from 'node:util';
import type * as shared from '@spamkt/shared';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import type { Tx } from '../../../platform/db/index.js';
import type { JobRunner } from '../../../platform/queue/index.js';
import type { ImportStorage } from '../../../platform/storage/import-storage.js';
import { XlsxError } from '../../../platform/xlsx/errors.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { countPhones, writePhoneIdentity } from '../customer-identity.repository.js';
import {
  type CustomerPatch,
  findEditableRow,
  updateCustomer,
} from '../customer-write.repository.js';
import { scopeIn } from '../customer.service.js';
import { lockProfilePhone, phoneOwner } from '../zalo-profile-link.js';
import { failRunningImport, finish } from './import-finish.js';
import { startLookups } from './import-lookup.repository.js';
import { localToday, lockForRun, type RunningImport } from './import.repository.js';
import { decide, phoneIndexes, readMatchFile } from './match-evidence.js';
import * as repo from './match-import.repository.js';
import {
  type MatchProfile,
  type MatchResult,
  type MatchRow,
  parseMatchRow,
  sameCode,
} from './match-rules.js';

type RunnerJob = Parameters<JobRunner['run']>[1];
const BATCH_SIZE = 100;
const audit = new AuditWriter();

/** Fills what the locked customer lacks; a value it already has is never replaced. */
export async function applyRow(
  tx: Tx,
  importId: string,
  row: MatchRow,
  target: { customerId: string; userId: string; bidx: Buffer | undefined },
): Promise<void> {
  const { customerId, bidx } = target;
  const actor = { kind: 'user' as const, id: target.userId };
  const current = await findEditableRow(tx, customerId);
  if (current === undefined) throw new Error('IMPORT_CUSTOMER_MISSING');
  const patch: CustomerPatch = {};
  const filled: Exclude<shared.CustomerMatchField, 'phone'>[] = [];
  const kept: shared.CustomerMatchField[] = [];
  const asked = {
    customer_code: row.code,
    full_name: row.name,
    address: row.address,
    birth_date: row.birthDate,
    gender: row.gender,
  };
  for (const field of ['customer_code', 'full_name', 'address', 'birth_date', 'gender'] as const) {
    const value = asked[field];
    const stored = field === 'gender' && current.gender === 'unknown' ? null : current[field];
    if (value === null) continue;
    if (stored === null) {
      Object.assign(patch, { [field]: value });
      filled.push(field);
    } else if (field === 'customer_code' ? !sameCode(stored, value) : stored !== value)
      kept.push(field);
  }

  let phoneAdded = false;
  let warning: shared.CustomerMatchWarning | null = row.warning;
  if (row.phone !== null && bidx !== undefined) {
    const holder = await phoneOwner(tx, bidx);
    if (holder !== null) {
      if (holder !== customerId) warning = 'phone_taken';
    } else if ((await countPhones(tx, customerId)) > 0) kept.push('phone');
    else {
      const identityId = await writePhoneIdentity(tx, { customerId, e164: row.phone, bidx });
      if (identityId === undefined) warning = 'phone_taken';
      else {
        phoneAdded = true;
        await audit.record(tx, {
          action: 'customer.identity_changed',
          actor,
          objectId: customerId,
          after: { action: 'added', kind: 'phone', identityId },
        });
      }
    }
  }
  if (filled.length > 0 || phoneAdded) {
    if (!(await updateCustomer(tx, customerId, current.version, patch, { keepProvisional: true })))
      throw new Error('IMPORT_CUSTOMER_MOVED'); // impossible under the row lock
  }
  if (filled.length > 0)
    await audit.record(tx, {
      action: 'customer.updated',
      actor,
      objectId: customerId,
      after: { fields: filled },
    });
  await repo.markApplied(tx, importId, row.row, {
    filled: phoneAdded ? [...filled, 'phone'] : filled,
    kept,
    warning,
  });
}

/** The run's own decision over the whole file, taken before any customer is locked. */
interface Decision {
  indexes: ReadonlyMap<string, Buffer>;
  results: ReadonlyMap<number, MatchResult>;
  profiles: ReadonlyMap<string, MatchProfile>;
  owners: ReadonlyMap<string, string>;
}
const decideAll = async (
  tx: Tx,
  rows: readonly MatchRow[],
  indexes: ReadonlyMap<string, Buffer>,
): Promise<Decision> => {
  const { results, profiles, owners } = await decide(tx, rows, indexes);
  return { indexes, results: new Map(results.map((r) => [r.row, r])), profiles, owners };
};

async function runBatch(
  tx: Tx,
  id: string,
  current: RunningImport,
  rows: readonly MatchRow[],
  start: Decision,
): Promise<void> {
  const batch = rows.slice(current.processedRows, current.processedRows + BATCH_SIZE);
  const pending = await repo.pendingMatches(
    tx,
    id,
    batch.map((r) => r.row),
  );
  if (pending.size === 0) return;
  const { indexes } = start;
  // Lock order of every phone writer: phones, then customers by ascending id.
  const phones = batch.flatMap((r) =>
    pending.has(r.row) && r.phone ? [indexes.get(r.phone)!] : [],
  );
  for (const bidx of phones.sort(Buffer.compare)) await lockProfilePhone(tx, bidx);
  const ids = [...pending.values()];
  await repo.lockCustomers(tx, ids);
  // Each customer appears once in a run, so a difference was made by someone else: decide again.
  const fresh = new Map((await repo.loadProfiles(tx, ids)).map((p) => [p.id, p]));
  const owners = await repo.phoneOwners(tx, phones);
  const same =
    ids.every((c) => isDeepStrictEqual(fresh.get(c), start.profiles.get(c))) &&
    phones.every((p) => owners.get(p.toString('hex')) === start.owners.get(p.toString('hex')));
  const { results } = same ? start : await decideAll(tx, rows, indexes);
  const segment = await repo.isSegmentList(tx, id);
  for (const row of batch) {
    const customerId = pending.get(row.row);
    if (customerId === undefined) continue;
    const now = results.get(row.row);
    if (now?.outcome !== 'matched' || now.customerId !== customerId)
      await repo.markChanged(tx, id, row.row);
    // Owner 26/12/2026: with a phone, Zalo tells who it is, not the name.
    else if (segment && now.matchedBy === 'unique_name' && row.phone !== null)
      await repo.markNameOnly(tx, id, row.row);
    else
      await applyRow(tx, id, row, {
        customerId,
        userId: current.confirmedBy,
        bidx: row.phone === null ? undefined : indexes.get(row.phone),
      });
  }
}

export async function runMatchImport(
  id: string,
  fileKey: string,
  job: RunnerJob,
  storage: Pick<ImportStorage, 'getObject'>,
  crypto: CryptoService,
): Promise<void> {
  const bytes = await storage.getObject(job.tenantId, fileKey);
  if (bytes === undefined) return failRunningImport(job, id, 'file_unreadable');
  let rows: MatchRow[];
  try {
    const today = await job.inTenant(localToday);
    rows = (await readMatchFile(bytes)).map((row) => parseMatchRow(row, today));
  } catch (error) {
    if (error instanceof XlsxError) return failRunningImport(job, id, 'file_unreadable');
    throw error;
  }

  const start = await job.inTenant(async (tx) =>
    decideAll(tx, rows, await phoneIndexes(crypto, tx, job.tenantId, rows)),
  );
  for (let more = true; more;) {
    more = await job.inTenant(async (tx) => {
      const current = await lockForRun(tx, id);
      if (current === undefined || current.status !== 'running') return false;
      const loaded = await loadEffectivePermissions(tx, current.confirmedBy);
      const scope = loaded === undefined ? undefined : scopeIn(loaded.effective, 'customer.import');
      // ADR 0003 M6: customer.import is usable only at all; branch counts as revoked.
      if (scope === undefined || !scope.all) {
        await finish(tx, id, current, 'failed', 'permission_revoked');
        return false;
      }
      if (current.processedRows < rows.length) await runBatch(tx, id, current, rows, start);
      const next = Math.min(rows.length, current.processedRows + BATCH_SIZE);
      await repo.advance(tx, id, next);
      if (next < rows.length) return true;
      await finish(tx, id, current, 'completed');
      await startLookups(tx, job.tenantId, id, rows);
      return false;
    });
  }
}
