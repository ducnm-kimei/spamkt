import { CUSTOMER_EXPORT_FIELDS, maskPhone } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue, JobError, type JobHandlers, type JobRunner } from '../../platform/queue/index.js';
import type { ExportStorage } from '../../platform/storage/export-storage.js';
import { writeXlsx } from '../../platform/xlsx/write.js';
import { nameOf } from '../chat/content-mask.js';
import * as repository from './customer-export.repository.js';

export const CUSTOMER_EXPORT_JOB = 'customer.export';
// Fixed namespace, shared with the established deterministic maintenance-job style.
const NAMESPACE = '6f1c2b8e-5d3a-4c1e-9b7f-2a4d6e8c0b13';
const DAY = 86_400_000;
const LEASE_MS = 60_000;
export const CUSTOMER_EXPORT_HEADERS = [
  'Họ tên',
  'Số điện thoại',
  'Cơ sở chính',
  'Nhãn',
  'Hạng',
  'Giai đoạn',
  'Nguồn',
  'Ngày tạo',
  'Người phụ trách',
] as const;
const dateFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
type Row = repository.CustomerExportRecord;
type Context = Parameters<JobRunner['run']>[1];
export interface CustomerExportJobDeps {
  readonly storage: Pick<ExportStorage, 'exportKey' | 'putObject' | 'deleteObject'>;
  readonly redis: Redis;
}
export const exportPurgeJobId = (id: string, expiry: string) =>
  uuidv5(`${id.toLowerCase()}/purge/${expiry}`, NAMESPACE);
const generationId = (id: string, version: number) =>
  uuidv5(`${id.toLowerCase()}/generation/${version}`, NAMESPACE);
// One PUT per claimed generation: its cleanup is distinct from expiry/failed purges that may
// already have completed while that PUT was in flight. The id also identifies its sole target.
const generationCleanupJobId = (id: string, version: number) =>
  exportPurgeJobId(id, `failed-upload/${version}`);
const request = (tenantId: string, id: string) =>
  ({ tenantId, type: 'customer.file_purge', version: 1, data: { kind: 'export', id } }) as const;
const schedule = (tx: Tx, row: Row, expiry: string) =>
  enqueue(tx, request(row.tenantId, row.id), undefined, {
    jobId: exportPurgeJobId(row.id, expiry),
  });
export async function claimCustomerExportForUpload(tx: Tx, row: Row, key: string, expiry: Date) {
  const version = await repository.claimCustomerExport(tx, row, key, expiry);
  if (version === undefined) throw retry();
  await schedule(tx, row, expiry.toISOString());
  return version;
}
const clock = async (tx: Tx) => {
  const result = await tx.execute<{ now: string }>(
    sql`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`,
  );
  return new Date(result.rows[0]!.now);
};
const retry = () => new JobError('JOB_HANDLER_FAILED');

/** A lost lease fences DB publication by version. Distinct object keys fence late S3 writes too.
 * Purge enumerates those deterministic generations, so replacing file_key loses no cleanup marker.
 * All Redis/S3 I/O is outside tenant transactions; all tenant SQL is in job.inTenant. */
async function leased(
  deps: CustomerExportJobDeps,
  job: Context,
  id: string,
  run: (ensure: () => Promise<void>) => Promise<void>,
) {
  const key = `customer-export:${job.tenantId}:${id}:lease`;
  const token = uuidv7();
  if ((await deps.redis.set(key, token, 'PX', LEASE_MS, 'NX')) !== 'OK') return job.delay(1_000);
  const renew = () =>
    deps.redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
      1,
      key,
      token,
      LEASE_MS,
    );
  let healthy = true;
  let renewing: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    renewing = renewing.then(async () => {
      try {
        healthy = healthy && (await renew()) === 1;
      } catch {
        healthy = false;
      }
    });
  }, LEASE_MS / 3).unref();
  const ensure = async () => {
    if (!healthy || (await renew()) !== 1) throw retry();
  };
  try {
    await run(ensure);
  } finally {
    clearInterval(timer);
    await renewing;
    await deps.redis
      .eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        key,
        token,
      )
      .catch(() => undefined); // expires on its own; never delete another attempt's lease
  }
}

async function fail(tx: Tx, row: Row, code: string) {
  const version = await repository.failCustomerExport(tx, row, code);
  if (version !== undefined && row.fileKey !== null) await schedule(tx, row, 'failed');
}

async function deleteExportGenerations(
  deps: CustomerExportJobDeps,
  tenantId: string,
  id: string,
  row: Pick<Row, 'fileKey' | 'version'>,
) {
  if (row.fileKey) await deps.storage.deleteObject(tenantId, row.fileKey);
  for (let version = 2; version <= row.version; version++) {
    const key = deps.storage.exportKey(tenantId, generationId(id, version));
    if (key !== row.fileKey) await deps.storage.deleteObject(tenantId, key);
  }
}

async function generate(
  deps: CustomerExportJobDeps,
  job: Context,
  id: string,
  ensure: () => Promise<void>,
) {
  const claimed = await job.inTenant(async (tx) => {
    const row = await repository.lockCustomerExport(tx, id);
    if (!row) return undefined;
    if ((row.status === 'failed' || row.status === 'expired') && row.fileKey !== null)
      return { kind: 'cleanup' as const, row };
    if (row.status !== 'pending' && row.status !== 'running') return undefined;
    const now = await clock(tx);
    if (row.status === 'running' && row.fileExpiresAt !== null && row.fileExpiresAt <= now) {
      await fail(tx, row, 'file_expired');
      return undefined;
    }
    const access = await repository.currentCustomerExportAccess(tx, row);
    if (!repository.currentCustomerExportAccessCovers(row, access)) {
      await fail(tx, row, 'permission_revoked');
      return undefined;
    }
    const count = await repository.countCustomerExportRows(tx, row, access);
    if (count > row.rowCount) {
      await fail(tx, row, 'rows_changed');
      return undefined;
    }
    const rows = await repository.listCustomerExportRows(tx, row, access, row.rowCount + 1);
    if (rows.length > row.rowCount) {
      await fail(tx, row, 'rows_changed');
      return undefined;
    }
    const key = deps.storage.exportKey(job.tenantId, generationId(row.id, row.version + 1));
    const expiry = new Date(now.getTime() + DAY);
    const version = await claimCustomerExportForUpload(tx, row, key, expiry); // schedule before upload
    return {
      kind: 'upload' as const,
      row: { ...row, status: 'running' as const, fileKey: key, fileExpiresAt: expiry, version },
      rows,
    };
  });
  if (!claimed) return;
  await ensure();
  if (claimed.kind === 'cleanup') {
    await deleteExportGenerations(deps, job.tenantId, id, claimed.row);
    return;
  }
  const { row, rows } = claimed;
  const authorized = await job.inTenant(async (tx) => {
    const current = await repository.lockCustomerExport(tx, id);
    if (!current || current.version !== row.version || current.status !== 'running') return false;
    const access = await repository.currentCustomerExportAccess(tx, current);
    if (repository.currentCustomerExportAccessCovers(current, access)) return true;
    await fail(tx, current, 'permission_revoked');
    return false;
  });
  if (!authorized) return;
  const values = rows.map((r) => {
    const text = (s: string | null) => nameOf(s, false) ?? '';
    const fields: Record<(typeof CUSTOMER_EXPORT_FIELDS)[number], string> = {
      name: text(r.name),
      phone: r.phone === null ? '' : maskPhone(r.phone),
      primary_branch: text(r.branchName),
      tags: r.tags.map(text).join(', '),
      tier: text(r.tier),
      stage: text(r.stage),
      source: text(r.source),
      created_at: dateFormat.format(new Date(r.createdAt)),
      assignees: r.assignees.map(text).join(', '),
    };
    return CUSTOMER_EXPORT_FIELDS.map((field) => fields[field]);
  });
  try {
    await deps.storage.putObject(
      job.tenantId,
      row.fileKey,
      writeXlsx({
        sheetName: 'Khách hàng',
        headers: CUSTOMER_EXPORT_HEADERS,
        rows: values,
      }),
    );
  } catch {
    if (job.finalAttempt) {
      const cleanup = await job.inTenant(async (tx) => {
        const current = await repository.lockCustomerExport(tx, id);
        if (current?.status === 'ready' && current.fileKey === row.fileKey) return false;
        await fail(tx, row, 'storage_failed');
        // Persist before DELETE: a failed delete or worker death must leave durable work,
        // including when the stale failure CAS lost to expiry or a newer generation.
        await enqueue(tx, request(job.tenantId, id), undefined, {
          jobId: generationCleanupJobId(id, row.version),
        });
        return true;
      });
      if (cleanup) await deps.storage.deleteObject(job.tenantId, row.fileKey);
    }
    throw retry();
  }
  try {
    await ensure();
  } catch (error) {
    // The lease may expire while the object store is finishing this generation. Fence the
    // completed write locally; a redelivery also sweeps terminal generations from the row.
    try {
      await deleteExportGenerations(deps, job.tenantId, id, row);
    } catch {
      await job.inTenant((tx) => enqueue(tx, request(job.tenantId, id)));
      throw retry();
    }
    throw error;
  }
  const published = await job.inTenant(async (tx) => {
    const current = await repository.lockCustomerExport(tx, id);
    if (!current) return false;
    if (current.fileKey === row.fileKey && current.status === 'ready') return true;
    if (current.version !== row.version || current.status !== 'running') return false;
    const access = await repository.currentCustomerExportAccess(tx, current);
    if (!repository.currentCustomerExportAccessCovers(current, access)) {
      await fail(tx, current, 'permission_revoked');
      return false;
    }
    if (current.fileExpiresAt! <= (await clock(tx))) {
      await fail(tx, current, 'file_expired');
      return false;
    }
    const expiry = await repository.completeCustomerExport(tx, id, row.version, row.fileKey);
    if (!expiry) return false;
    await schedule(tx, row, expiry.toISOString());
    return true;
  });
  // This key belongs only to this claim. A newer version can never publish it.
  if (!published) await deps.storage.deleteObject(job.tenantId, row.fileKey);
}

async function purge(
  deps: CustomerExportJobDeps,
  job: Context,
  id: string,
  ensure: () => Promise<void>,
) {
  const state = await job.inTenant(async (tx) => {
    const row = await repository.lockCustomerExport(tx, id);
    if (!row || !row.fileKey) return undefined;
    for (let version = 2; version <= row.version; version++) {
      if (job.jobId !== generationCleanupJobId(id, version)) continue;
      const key = deps.storage.exportKey(job.tenantId, generationId(id, version));
      if (row.status === 'ready' && row.fileKey === key) return undefined;
      return { kind: 'generation' as const, key };
    }
    const now = await clock(tx);
    if (row.status !== 'failed' && row.fileExpiresAt! > now) {
      await schedule(tx, row, row.fileExpiresAt!.toISOString());
      return { kind: 'delay' as const, milliseconds: row.fileExpiresAt!.getTime() - now.getTime() };
    }
    if (row.status === 'running') {
      const version = await repository.failExpiredRunningCustomerExport(tx, row);
      if (version === undefined) throw retry();
      await schedule(tx, row, 'failed');
      return { kind: 'purge' as const, row: { ...row, status: 'failed' as const, version } };
    }
    return { kind: 'purge' as const, row };
  });
  if (!state) return;
  if (state.kind === 'generation') {
    await ensure();
    await deps.storage.deleteObject(job.tenantId, state.key);
    await ensure();
    return;
  }
  if (state.kind === 'delay') return job.delay(Math.max(1, state.milliseconds));
  const { row } = state;
  await ensure();
  await deleteExportGenerations(deps, job.tenantId, id, row);
  await ensure();
  await job.inTenant(async (tx) => {
    if (row.status === 'ready')
      await repository.expireReadyCustomerExport(tx, id, row.version, row.fileKey!);
    else if (row.status === 'failed' && row.fileDeletedAt === null)
      await repository.markFailedCustomerExportDeleted(tx, id, row.version, row.fileKey!);
  });
}

export function createCustomerExportHandlers(deps: CustomerExportJobDeps): JobHandlers {
  return {
    [CUSTOMER_EXPORT_JOB]: {
      1: {
        run: (data, job) =>
          leased(deps, job, String(data.exportId), (ensure) =>
            generate(deps, job, String(data.exportId), ensure),
          ),
      },
    },
    'customer.file_purge': {
      1: {
        run: (data, job) =>
          leased(deps, job, String(data.id), (ensure) => purge(deps, job, String(data.id), ensure)),
      },
    },
  };
}
