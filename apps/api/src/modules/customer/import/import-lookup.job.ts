// Owner 24-25/12/2026 (segment-import-spec.md §3-§4); CLAUDE.md invariants 1, 2, 5, 6, 7, 8. A list
// uploaded into a segment: one phone per turn of its Zalo account (25 an hour, shared with campaign
// lookups), then the row joins an existing customer, becomes a new one, or waits for a person. The
// gateway is asked outside any transaction. No log, error or audit carries a phone, name or Zalo id.
import {
  isPlatformBlockedGlobalId,
  normalizeZaloDisplayName,
  type PhoneLookupResult,
} from '@spamkt/shared';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import type { Tx } from '../../../platform/db/index.js';
import {
  classify,
  JobError,
  type JobHandlers,
  type JobRunner,
} from '../../../platform/queue/index.js';
import type { ImportStorage } from '../../../platform/storage/import-storage.js';
import { XlsxError } from '../../../platform/xlsx/errors.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { isBlockedThread } from '../../channel/blocked-contacts.js';
import { lockAccountFeed, LOOKUP_INTERVAL_MS, lookupWaitMs } from '../../channel/lookup-pace.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { globalIdOwner, lockGlobalId } from '../customer-global-id.js';
import { phoneBlindIndex } from '../customer-write.service.js';
import { scopeIn } from '../customer.service.js';
import { linkFoundUid } from '../found-uid-link.js';
import { lockProfilePhone } from '../zalo-profile-link.js';
import * as repo from './import-lookup.repository.js';
import { localToday, lockForRun } from './import.repository.js';
import { decideFound } from './lookup-rules.js';
import { readMatchFile } from './match-evidence.js';
import { applyRow } from './match-import.job.js';
import { lockCustomers } from './match-import.repository.js';
import { type MatchRow, parseMatchRow } from './match-rules.js';

type Job = Parameters<JobRunner['run']>[1];
/** Answers without a verdict before a row is given up. */
export const IMPORT_LOOKUP_MAX_ATTEMPTS = 2;
export const IMPORT_PROFILE_WAIT_MS = 10_000;
const SUSPENDED_RETRY_MS = 3_600_000;
const FAULT_RETRY_MS = 15 * 60_000;
/** Tries of a phone whose lookups all time out. */
const IMPORT_LOOKUP_MAX_TIMEOUTS = 5;
const DISCONNECTED_RETRY_MS = 5 * 60_000;
const audit = new AuditWriter();

export interface ImportLookupDeps {
  storage: Pick<ImportStorage, 'getObject'>;
  crypto: CryptoService;
  lookup: (input: {
    tenantId: string;
    channelAccountId: string;
    phone: string;
  }) => Promise<PhoneLookupResult>;
  /** getUserInfo of a found person: their Zalo name, and the globalId when the lookup had none. */
  profile: (input: {
    tenantId: string;
    channelAccountId: string;
    uid: string;
  }) => Promise<{ displayName: string | null; globalId: string | null } | null>;
}
export interface FoundPerson {
  uid: string;
  globalId: string | null;
  name: string | null;
}

/** Creates the customer of a row; the Zalo id joins them only while nobody else has it. */
export async function createListed(
  tx: Tx,
  input: {
    importId: string;
    row: MatchRow;
    accountId: string;
    userId: string;
    bidx: Buffer | undefined;
  },
  found: FoundPerson | null,
  matchedBy: 'created' | 'staff',
): Promise<string> {
  const { importId, row, accountId, userId, bidx } = input;
  const customerId = await repo.insertListedCustomer(tx, found?.name ?? null);
  await audit.record(tx, {
    action: 'customer.created',
    actor: { kind: 'user', id: userId },
    objectId: customerId,
    after: { source: 'import', withPhone: row.phone !== null },
  });
  if (found !== null && (await repo.uidOwner(tx, accountId, found.uid)) === null)
    await linkFoundUid(tx, {
      customerId,
      accountId,
      uid: found.uid,
      globalId: found.globalId,
      strict: true,
    });
  await repo.markResolved(tx, importId, row.row, matchedBy, customerId);
  await applyRow(tx, importId, row, { customerId, userId, bidx });
  return customerId;
}

/** Joins a row to an existing customer and fills what they lack. */
export async function mergeListed(
  tx: Tx,
  input: {
    importId: string;
    row: MatchRow;
    accountId: string;
    userId: string;
    bidx: Buffer | undefined;
  },
  target: { customerId: string; by: 'zalo_id' | 'zalo_name' | 'staff' },
  found: FoundPerson | null,
): Promise<boolean> {
  const { importId, row, accountId, userId, bidx } = input;
  const renamed = await repo.zaloRenamed(tx, target.customerId, found?.name ?? null);
  // The globalId of another customer: the person chose this one, so the Zalo stays with its owner.
  const globalOwner =
    found === null || found.globalId === null ? null : await globalIdOwner(tx, found.globalId);
  const elsewhere =
    found !== null &&
    globalOwner !== null &&
    globalOwner !== target.customerId &&
    (await repo.uidOwner(tx, accountId, found.uid)) !== globalOwner;
  if (elsewhere && target.by !== 'staff') return false;
  const linked =
    found === null || elsewhere
      ? target.customerId
      : await linkFoundUid(tx, {
          customerId: target.customerId,
          accountId,
          uid: found.uid,
          globalId: found.globalId,
          strict: true,
        });
  if (linked === null && target.by !== 'staff') return false;
  const customerId = linked ?? target.customerId;
  await lockCustomers(tx, [customerId]);
  // Merged away while this waited: nothing is written to a hidden profile.
  if (await repo.isMerged(tx, customerId)) return false;
  await repo.markResolved(tx, importId, row.row, target.by, customerId);
  await applyRow(
    tx,
    importId,
    renamed && row.warning === null ? { ...row, warning: 'zalo_renamed' } : row,
    { customerId, userId, bidx },
  );
  return true;
}

async function noVerdict(
  tx: Tx,
  importId: string,
  row: number,
  most = IMPORT_LOOKUP_MAX_ATTEMPTS,
): Promise<void> {
  const open = await repo.lockRow(tx, importId, row, 'lookup_waiting');
  if (open === undefined) return;
  await repo.countAttempt(tx, importId, row);
  if (open.attempts + 1 >= most) await repo.markReason(tx, importId, row, 'lookup_failed');
}

async function settle(
  tx: Tx,
  input: { importId: string; row: MatchRow; accountId: string; userId: string; bidx: Buffer },
  result: PhoneLookupResult,
  name: string | null,
): Promise<void> {
  const { importId, row, accountId, bidx } = input;
  // Import, row, globalId, phone, then customers: the order of every other writer.
  if ((await lockForRun(tx, importId)) === undefined) return;
  const open = await repo.lockRow(tx, importId, row.row, 'lookup_waiting');
  if (open === undefined) return;
  // Quota taken by staff, or the session is down: nothing was asked, a later turn tries again.
  if (result.status === 'rate_limited' || result.status === 'not_connected') return;
  if (result.status === 'failed') {
    // A timeout often means Zalo was never asked (the command waited behind others).
    return noVerdict(
      tx,
      importId,
      row.row,
      result.reason === 'timeout' ? IMPORT_LOOKUP_MAX_TIMEOUTS : IMPORT_LOOKUP_MAX_ATTEMPTS,
    );
  }
  // Zalo's own accounts and the account itself are nobody to message.
  if (
    result.status !== 'found' ||
    isPlatformBlockedGlobalId(result.globalId) ||
    (await repo.isSelf(tx, accountId, result.uid)) ||
    (await isBlockedThread(tx, accountId, result.uid))
  )
    return repo.markReason(tx, importId, row.row, 'zalo_not_found');
  const { uid, globalId } = result;
  if (globalId !== null) await lockGlobalId(tx, globalId);
  await lockProfilePhone(tx, bidx);
  const evidence = await repo.foundEvidence(tx, {
    importId,
    row,
    accountId,
    bidx,
    uid,
    globalId,
    name,
    sharedName: open.sharedName,
  });
  const decision = decideFound(evidence);
  const found = { uid, globalId, name };
  if (decision.action === 'create') return void (await createListed(tx, input, found, 'created'));
  // open.hint: a person said that this row is not that customer, so only a person may join them.
  if (decision.action === 'merge' && decision.customerId !== open.hint) {
    const target = { customerId: decision.customerId, by: decision.by };
    if (await mergeListed(tx, input, target, found)) return;
  }
  const hint = decision.action === 'merge' ? decision.customerId : decision.hint;
  await repo.markReview(tx, importId, row.row, { hint, ...found });
  // Owner 26/12/2026: a person only confirms joins. Nobody to join (the namesakes of the file are other
  // people on Zalo, or gone): a new customer. Not when some namesakes were left out of the list.
  if (open.manyNames) return;
  if ((await repo.reviewRows(tx, importId, [row.row])).get(row.row)?.candidates.length === 0)
    await createListed(tx, input, found, 'created');
}

type Turn = { next: 'end' } | { next: 'wait'; ms: number } | { next: 'ask'; row: number };

async function nextTurn(tx: Tx, id: string, accountId: string): Promise<Turn> {
  await lockAccountFeed(tx, accountId);
  if ((await lockForRun(tx, id)) === undefined) return { next: 'end' };
  const run = await repo.lookupRun(tx, id);
  if (run === undefined) return { next: 'end' };
  const loaded = await loadEffectivePermissions(tx, run.confirmedBy);
  const scope = loaded === undefined ? undefined : scopeIn(loaded.effective, 'customer.import');
  if (!run.accountActive || !run.fileAvailable || scope?.all !== true) {
    await repo.stopLookups(tx, id);
    return { next: 'end' };
  }
  const row = await repo.nextWaitingRow(tx, id);
  if (row === undefined) {
    await repo.setLookupStatus(tx, id, 'done');
    return { next: 'end' };
  }
  const wait = await lookupWaitMs(tx, accountId);
  if (wait > 0) return { next: 'wait', ms: Math.max(1_000, wait) };
  await repo.takeTurn(tx, id, row);
  return { next: 'ask', row };
}

/** The stored list; undefined when it is gone or unreadable. */
async function rowsOf(job: Job, storage: ImportLookupDeps['storage'], key: string) {
  const bytes = await storage.getObject(job.tenantId, key);
  if (bytes === undefined) return undefined;
  try {
    const today = await job.inTenant(localToday);
    return (await readMatchFile(bytes)).map((row) => parseMatchRow(row, today));
  } catch (error) {
    if (error instanceof XlsxError) return undefined;
    throw error;
  }
}

/** One turn: milliseconds until the next one, or null when the lookups are over. */
async function tick(id: string, job: Job, deps: ImportLookupDeps): Promise<number | null> {
  const run = await job.inTenant((tx) => repo.lookupRun(tx, id));
  if (run === undefined) return null;
  if (run.suspended) return SUSPENDED_RETRY_MS;
  const { accountId, confirmedBy: userId } = run;
  const turn = await job.inTenant((tx) => nextTurn(tx, id, accountId));
  if (turn.next === 'end') return null;
  if (turn.next === 'wait') return turn.ms;
  const rows = await rowsOf(job, deps.storage, run.fileKey);
  if (rows === undefined) {
    await job.inTenant((tx) => repo.stopLookups(tx, id));
    return null;
  }
  const row = rows.find((r) => r.row === turn.row);
  const phone = row?.phone ?? null;
  if (row === undefined || phone === null) {
    await job.inTenant((tx) => repo.markReason(tx, id, turn.row, 'lookup_failed'));
    return 1_000;
  }
  const { tenantId } = job;
  const binding = { tenantId, channelAccountId: accountId, phone };
  const failed = { ...binding, status: 'failed', reason: 'provider_error' } as const;
  // An error may quote the phone, so it is dropped.
  let result: PhoneLookupResult = await deps.lookup(binding).catch(() => failed);
  let name: string | null = null;
  if (result.status === 'found') {
    name = normalizeZaloDisplayName(result.name ?? null);
    // One profile call per ten minutes: only for what the lookup itself did not answer.
    const profile =
      name !== null && result.globalId !== null
        ? null
        : await deps
            .profile({ tenantId, channelAccountId: accountId, uid: result.uid })
            .catch(() => null);
    name ??= normalizeZaloDisplayName(profile?.displayName ?? null);
    result = { ...result, globalId: result.globalId ?? profile?.globalId ?? null };
  }
  const save = (answer: PhoneLookupResult) =>
    job.inTenant(async (tx) => {
      const bidx = await phoneBlindIndex(deps.crypto, tx, tenantId, phone);
      await settle(tx, { importId: id, row, accountId, userId, bidx }, answer, name);
    });
  try {
    await save(result);
  } catch {
    // Someone wrote the same person meanwhile, or this row cannot be stored: it is asked once more
    // and then reported. One row never ends the lookups of the others.
    await job.inTenant((tx) => noVerdict(tx, id, row.row));
  }
  return result.status === 'not_connected' ? DISCONNECTED_RETRY_MS : LOOKUP_INTERVAL_MS;
}

export function createImportLookupHandlers(deps: ImportLookupDeps): JobHandlers {
  const runner: JobRunner = {
    async run(data, job) {
      const id = String(data.importId);
      let next: number | null;
      try {
        next = await tick(id, job, deps);
      } catch (error) {
        // The run lasts days, its retries are eight in all: once spent, a passing fault only waits.
        // The purge of the file ends it at the latest.
        if (classify(error) instanceof JobError) {
          if (job.finalAttempt !== true) throw error;
          next = FAULT_RETRY_MS;
        } else {
          await job.inTenant((tx) => repo.stopLookups(tx, id)).catch(() => undefined);
          throw error;
        }
      }
      if (next !== null) return job.delay(next);
    },
  };
  return { 'customer.import_lookup': { 1: runner } };
}
