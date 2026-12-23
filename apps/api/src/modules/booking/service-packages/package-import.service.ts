// S13-08c; erd.md §18; permissions.md §7.12. Package catalogue import: preview (file stored,
// nothing applied), creator-only confirm (one transaction), 7-day file purge. Gate: booking.settings
// at scope `all`, re-read in withTenant. No cell text in a log, row, audit or answer: only counts.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { enqueue, type JobRunner } from '../../../platform/queue/index.js';
import { ImportStorage } from '../../../platform/storage/import-storage.js';
import { XlsxError } from '../../../platform/xlsx/errors.js';
import { readXlsx, type XlsxRow } from '../../../platform/xlsx/read.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { buildNameMap, importKey } from '../../customer/import/import-rows.js';
import { xlsxDetail } from '../../customer/import/import.service.js';
import { effectiveOf, isUuid, requireAllScope } from '../booking-access.js';
import { type PackageImportContext, planPackageImport } from './package-import-rows.js';
import * as packages from './service-packages.repository.js';
type Actor = { tenantId: string; userId: string };
type ImportRow = shared.ServicePackageImportStatus & { fileKey: string } & Record<
    'fileDeleted' | 'expired',
    boolean
  >;
type PurgeRow = Pick<ImportRow, 'status' | 'fileKey' | 'fileDeleted'> & { fileExpiresAt: Date };
const CODES = { ...shared.CUSTOMER_IMPORT_ERROR_CODES, ...shared.SERVICE_PACKAGE_ERROR_CODES };
const notFound = () => new AppException(404, shared.API_ERROR_CODES.NOT_FOUND);
const ISO = (column: string) =>
  sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

/** The creator's row (SQL names only granted columns); 404 when absent, not theirs or malformed. */
async function loadImport(tx: Tx, id: string, createdBy: string, lock?: 'update') {
  if (!isUuid(id)) throw notFound();
  const { rows } =
    await tx.execute<ImportRow>(sql`SELECT id::text AS "id", status, row_count AS "rowCount",
      jsonb_build_object('valid', preview_valid, 'duplicate', preview_duplicate,
        'invalid', preview_invalid) AS "preview",
      processed_rows AS "processedRows", created_count AS "created", updated_count AS "updated",
      invalid_count AS "invalid", errors, failure_code AS "failureCode",
      ${ISO('created_at')} AS "createdAt", ${ISO('confirmed_at')} AS "confirmedAt",
      ${ISO('completed_at')} AS "completedAt", ${ISO('file_expires_at')} AS "fileExpiresAt",
      file_key AS "fileKey", file_deleted_at IS NOT NULL AS "fileDeleted",
      (status = 'expired' OR file_expires_at <= now()) AS "expired"
    FROM service_package_imports WHERE id = ${id}::uuid AND created_by = ${createdBy}::uuid
    ${lock === 'update' ? sql`FOR UPDATE` : sql``}`);
  if (rows[0] === undefined) throw notFound();
  return rows[0];
}

/** The row locked for the purge (FOR UPDATE), or undefined (absent or another tenant). */
async function lockForPurge(tx: Tx, id: string): Promise<PurgeRow | undefined> {
  const { rows } = await tx.execute<Omit<PurgeRow, 'fileExpiresAt'> & { expiresMs: string }>(
    sql`SELECT status, file_key AS "fileKey",
      (extract(epoch FROM file_expires_at) * 1000)::bigint::text AS "expiresMs",
      file_deleted_at IS NOT NULL AS "fileDeleted"
    FROM service_package_imports WHERE id = ${id}::uuid FOR UPDATE`,
  );
  const row = rows[0];
  return row && { ...row, fileExpiresAt: new Date(Number(row.expiresMs)) };
}

const toStatus = (row: ImportRow) =>
  z.object(shared.servicePackageImportStatusSchema.shape).parse(row);

const mapped = (e: unknown): never => {
  if (packages.isNameTaken(e)) throw new AppException(409, CODES.SERVICE_PACKAGE_NAME_TAKEN);
  if (packages.isGuard(e, 'service_package_archived'))
    throw new AppException(409, CODES.SERVICE_PACKAGE_ARCHIVED);
  if (packages.isGuard(e, 'service_package_item_service_inactive'))
    throw new AppException(422, CODES.SERVICE_PACKAGE_SERVICE_INVALID);
  throw e;
};
/** Columns of the template before `Loại gói` and `Số ngày hiệu lực` (S31-03). */
const LEGACY_HEADER_COUNT = 5;
const isHeaderMismatch = (e: unknown) => e instanceof XlsxError && e.reason === 'header_mismatch';

/** Also reads a file of the older 5-column template, so a stored preview can still be confirmed. */
async function readRows(bytes: Uint8Array): Promise<XlsxRow[]> {
  const headers = shared.SERVICE_PACKAGE_IMPORT_HEADERS;
  const read = async (count: number) =>
    (await readXlsx(bytes, { headers: headers.slice(0, count) })).rows;
  try {
    return await read(headers.length).catch(async (error: unknown) => {
      if (!isHeaderMismatch(error)) throw error;
      return read(LEGACY_HEADER_COUNT).catch((legacy: unknown) => {
        // Neither template: report the position against the current one.
        throw isHeaderMismatch(legacy) ? error : legacy;
      });
    });
  } catch (error) {
    if (!(error instanceof XlsxError)) throw error;
    throw new AppException(422, CODES.IMPORT_FILE_INVALID, xlsxDetail(error));
  }
}

/** Fresh lookups; `lock` takes the active services FOR SHARE (none archived before the commit). */
async function contextOf(tx: Tx, lock: boolean): Promise<PackageImportContext> {
  const existing = await packages.listPackages(tx, true);
  const { rows: services } = await tx.execute<{ id: string; name: string }>(
    sql`SELECT id::text AS "id", name FROM services WHERE status = 'active' ORDER BY id ${lock ? sql`FOR SHARE` : sql``}`,
  );
  return {
    services: buildNameMap(services),
    packages: existing.map((p) => ({ ...p, key: importKey(p.name) })),
    activeCount: await packages.countActive(tx),
  };
}

const firstErrors = (entries: ReadonlyArray<{ row: number; code?: string }>) =>
  entries
    .flatMap(({ row, code }) => (code === undefined ? [] : [{ row, code }]))
    .slice(0, shared.SERVICE_PACKAGE_IMPORT_ERRORS_MAX);

@Injectable()
export class PackageImportService {
  constructor(
    @Inject(ImportStorage) private readonly storage: ImportStorage,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  private run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(actor.tenantId, async (tx) => {
      requireAllScope(await effectiveOf(tx, actor.userId), 'booking.settings');
      return fn(tx);
    });
  }
  async preview(actor: Actor, bytes: Uint8Array): Promise<shared.ServicePackageImportPreview> {
    const { tenantId } = actor;
    const limit = async (tx: Tx) => {
      const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS "n"
        FROM service_package_imports WHERE created_at >=
          date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh'`);
      if ((rows[0]?.n ?? 0) >= shared.SERVICE_PACKAGE_IMPORTS_PER_DAY)
        throw new AppException(409, CODES.IMPORT_LIMIT);
    };
    const lookups = await this.run(actor, async (tx) => {
      await limit(tx);
      return contextOf(tx, false);
    });
    const plan = planPackageImport(await readRows(bytes), lookups);

    const id = uuidv7();
    const fileKey = this.storage.packageImportKey(tenantId, id);
    await this.storage.putObject(tenantId, fileKey, bytes);
    try {
      return await this.run(actor, async (tx) => {
        await limit(tx);
        const errors = firstErrors(plan.entries);
        const rowCount = plan.entries.length;
        const { counts } = plan;
        const { rows } = await tx.execute<{ at: string }>(sql`INSERT INTO service_package_imports
            (id, tenant_id, created_by, file_key, file_bytes, row_count, preview_valid,
             preview_duplicate, preview_invalid, errors, file_expires_at)
          VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${actor.userId}::uuid,
            ${fileKey}, ${bytes.byteLength}, ${rowCount}, ${counts.valid},
            ${counts.duplicate}, ${counts.invalid}, ${JSON.stringify(errors)}::jsonb,
            now() + interval '168 hours')
          RETURNING ${ISO('file_expires_at')} AS "at"`);
        const data = { kind: 'package_import', id } as const;
        await enqueue(tx, { tenantId, type: 'customer.file_purge', version: 1, data }, undefined, {
          jobId: uuidv5(`${id}/purge`, uuidv5.URL),
        });
        return shared.servicePackageImportPreviewSchema.parse({
          id,
          status: 'previewed',
          rowCount,
          ...counts,
          errors,
          fileExpiresAt: rows[0]!.at,
        });
      });
    } catch (error) {
      // Best effort: the purge job was never committed, so nothing else would remove the file.
      await this.storage.deleteObject(tenantId, fileKey).catch(() => undefined);
      throw error;
    }
  }

  async status(actor: Actor, id: string): Promise<shared.ServicePackageImportStatus> {
    return toStatus(await this.run(actor, (tx) => loadImport(tx, id, actor.userId)));
  }
  /** tx1 checks the row; the file is read outside any transaction; tx2 takes the catalogue lock,
   * then the row, re-checks it, re-plans on fresh lookups and writes every clean package. */
  async confirm(actor: Actor, id: string): Promise<shared.ServicePackageImportStatus> {
    const expired = () => new AppException(409, CODES.IMPORT_EXPIRED);
    const first = await this.run(actor, async (tx) => {
      const row = await loadImport(tx, id, actor.userId);
      if (row.status === 'expired') throw expired();
      if (row.status === 'previewed' && (row.expired || row.fileDeleted)) throw expired();
      return row;
    });
    if (first.status !== 'previewed') return toStatus(first);
    const bytes = await this.storage.getObject(actor.tenantId, first.fileKey);
    if (bytes === undefined) throw expired();
    const rows = await readRows(bytes);
    return this.run(actor, async (tx) => {
      await packages.lockCatalog(tx);
      const row = await loadImport(tx, id, actor.userId, 'update');
      if (row.status === 'expired') throw expired();
      if (row.status !== 'previewed') return toStatus(row);
      if (row.expired || row.fileDeleted) throw expired();
      const plan = planPackageImport(rows, await contextOf(tx, true));
      let created = 0;
      let updated = 0;
      for (const pkg of plan.packages) {
        const { name, description, price: referencePriceVnd, kind, validDays } = pkg;
        const fields = { name, description, referencePriceVnd, kind, validDays };
        if (pkg.existingId === undefined) {
          const packageId = await packages.insertPackage(tx, fields, actor.userId);
          await packages.replaceItems(tx, packageId, pkg.items);
          created += 1;
          continue;
        }
        const current = await packages.findPackage(tx, pkg.existingId, 'update');
        const next = {
          ...fields,
          sortOrder: current?.sortOrder ?? 0,
          status: 'active' as const,
        };
        if (
          current === undefined ||
          current.status !== 'active' ||
          current.version !== pkg.version ||
          !(await packages.updatePackage(tx, current.id, current.version, next, actor.userId))
        )
          throw new AppException(409, CODES.VERSION_CONFLICT);
        await packages.replaceItems(tx, current.id, pkg.items);
        updated += 1;
      }
      const invalid = plan.entries.length - plan.counts.valid;
      await tx.execute(sql`UPDATE service_package_imports
        SET status = 'completed', confirmed_by = ${actor.userId}::uuid, confirmed_at = now(),
            processed_rows = ${row.rowCount}, created_count = ${created},
            updated_count = ${updated}, invalid_count = ${invalid},
            errors = ${JSON.stringify(firstErrors(plan.entries))}::jsonb, completed_at = now(),
            version = version + 1, updated_at = now()
        WHERE id = ${id}::uuid AND status = 'previewed'`);
      await this.audit.record(tx, {
        action: 'booking.package_catalog_imported',
        actor: { kind: 'user', id: actor.userId },
        objectId: id,
        after: { status: 'completed', created, updated, invalid },
      });
      return toStatus(await loadImport(tx, id, actor.userId));
    }).catch(mapped);
  }
}

/**
 * customer.file_purge kind `package_import`: deletes the stored file once file_expires_at has
 * passed, then marks the row (`previewed` → `expired`; `completed`/`failed` keep their status).
 * Idempotent: a marked row is left alone and a missing object is tolerated.
 */
export async function purgePackageImport(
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
    await tx.execute(sql`UPDATE service_package_imports
      SET file_deleted_at = now(), version = version + 1, updated_at = now()${next}
      WHERE id = ${id}::uuid AND file_deleted_at IS NULL`);
  });
}
