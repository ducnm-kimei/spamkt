// S7-14c; US-CUS-12; permissions.md §7.8 item 2; CLAUDE.md invariants 1, 2, 7, 8. The upload and
// preview of a customer import: a bounded read of the raw .xlsx body, the scope's branches and the
// active tags (tx1), the in-memory row rules (14b), the stored file, then one transaction (tx2)
// that marks phones already known (blind index), writes the `previewed` row and enqueues the purge
// of the file (7 days). Nothing is written to customers here (confirm/job: 14d), so no
// customer.created audit or outbox. No log line and no stored field carries a name, phone, tag,
// branch name or cell text; the masked phone of `phone_exists` is in the answer only.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { enqueue } from '../../../platform/queue/index.js';
import { IMPORT_MAX_BYTES, ImportStorage } from '../../../platform/storage/import-storage.js';
import { XlsxError } from '../../../platform/xlsx/errors.js';
import { readXlsx, type XlsxRow } from '../../../platform/xlsx/read.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import { permissionsOf, scopeIn } from '../customer.service.js';
import { phoneBlindIndex } from '../customer-write.service.js';
import { buildNameMap, planImport } from './import-rows.js';
import * as repo from './import.repository.js';

type Actor = { tenantId: string; userId: string };
export const XLSX_MEDIA_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/** Previews (any status) a tenant may create per local day. */
export const IMPORT_PREVIEWS_PER_DAY = 20;
const ERRORS_MAX = 500;
const CODES = shared.CUSTOMER_IMPORT_ERROR_CODES;
export const fileInvalid = (detail: string) =>
  new AppException(422, CODES.IMPORT_FILE_INVALID, detail);
export const limitReached = () => new AppException(409, CODES.IMPORT_LIMIT);
export const notFound = () => new AppException(404, shared.API_ERROR_CODES.NOT_FOUND);
const importExpired = () => new AppException(409, CODES.IMPORT_EXPIRED);

function isConstraintViolation(error: unknown, constraint: string): boolean {
  let value: unknown = error;
  for (let depth = 0; depth < 5 && typeof value === 'object' && value !== null; depth += 1) {
    const cause = value as { code?: string; constraint?: string; cause?: unknown };
    if (cause.code === '23505' && cause.constraint === constraint) return true;
    value = cause.cause;
  }
  return false;
}

/**
 * The raw request body, at most IMPORT_MAX_BYTES: Content-Type must be the xlsx media type
 * (`content_type`); a declared or streamed size over the limit is `file_too_large` (never read past
 * the limit plus one chunk); an empty body is `not_xlsx`. On a refusal the rest of the body is
 * discarded, not kept, and the caller closes the connection after the answer.
 */
export function readBoundedBody(req: Request): Promise<Uint8Array> {
  const type = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (type !== XLSX_MEDIA_TYPE) return Promise.reject(fileInvalid('content_type'));
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > IMPORT_MAX_BYTES)
    return Promise.reject(fileInvalid('file_too_large'));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const stop = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onError);
    };
    const onData = (chunk: Buffer | string) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += bytes.byteLength;
      if (total > IMPORT_MAX_BYTES) {
        stop();
        chunks.length = 0;
        req.resume(); // discard the rest: the answer goes out with Connection: close
        reject(fileInvalid('file_too_large'));
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = () => {
      stop();
      if (total === 0) reject(fileInvalid('not_xlsx'));
      else resolve(new Uint8Array(Buffer.concat(chunks, total)));
    };
    const onError = () => {
      stop();
      reject(new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onError);
  });
}

/** `reason`, or `reason@R<row>C<column>` when the reader names a cell (never its text). */
export const xlsxDetail = (error: XlsxError) =>
  error.row !== undefined && error.column !== undefined
    ? `${error.reason}@R${error.row}C${error.column}`
    : error.reason;

@Injectable()
export class ImportService {
  constructor(
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(ImportStorage) private readonly storage: ImportStorage,
  ) {}

  async preview(actor: Actor, bytes: Uint8Array): Promise<shared.CustomerImportPreview> {
    const { tenantId } = actor;
    const lookups = await withTenant(tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const scope = scopeIn(effective, 'customer.import');
      // ADR 0003 M6 (S15-06a): customer.import is usable only at all; branch counts as not granted.
      if (scope === undefined || !scope.all) throw new AppException(403, PERMISSION_DENIED);
      if ((await repo.countPreviewsToday(tx)) >= IMPORT_PREVIEWS_PER_DAY) throw limitReached();
      return {
        branchesByName: buildNameMap(await repo.importBranches(tx, scope)),
        tagsByName: buildNameMap(await repo.activeTags(tx)),
        today: await repo.localToday(tx),
      };
    });

    let rows: XlsxRow[];
    try {
      ({ rows } = await readXlsx(bytes, { headers: shared.CUSTOMER_IMPORT_HEADERS }));
    } catch (error) {
      if (error instanceof XlsxError) throw fileInvalid(xlsxDetail(error));
      throw error;
    }
    const plan = planImport(rows, lookups);

    const id = uuidv7();
    const fileKey = this.storage.importKey(tenantId, id);
    await this.storage.putObject(tenantId, fileKey, bytes);
    try {
      return await withTenant(tenantId, async (tx) => {
        if ((await repo.countPreviewsToday(tx)) >= IMPORT_PREVIEWS_PER_DAY) throw limitReached();
        // Blind indexes of the valid rows' phones, then those already known to the tenant.
        const indexOf = new Map<number, string>();
        const bidx: Buffer[] = [];
        for (const { row, result } of plan.entries) {
          if (!result.ok || result.value.e164 === null) continue;
          const index = await phoneBlindIndex(this.crypto, tx, tenantId, result.value.e164);
          indexOf.set(row, index.toString('hex'));
          bidx.push(index);
        }
        const known = await repo.existingPhones(tx, bidx);

        let valid = 0;
        let duplicate = 0;
        let invalid = 0;
        const branchIds = new Set<string>();
        const errors: shared.CustomerImportRowErrorItem[] = [];
        for (const { row, result } of plan.entries) {
          let code: shared.CustomerImportRowError | undefined;
          if (!result.ok) code = result.code;
          else if (known.has(indexOf.get(row) ?? '')) code = 'phone_exists';
          if (code === undefined && result.ok) {
            valid += 1;
            branchIds.add(result.value.branchId);
            continue;
          }
          if (code === 'phone_exists' || code === 'phone_duplicate_file') duplicate += 1;
          else invalid += 1;
          if (errors.length < ERRORS_MAX) {
            // The masked phone exists only in this answer: never stored, never logged.
            const masked =
              code === 'phone_exists' && result.ok && result.value.e164 !== null
                ? { phoneMasked: shared.maskPhone(result.value.e164) }
                : {};
            errors.push({ row, code: code!, ...masked });
          }
        }
        const stored = errors.map(({ row, code }) => ({ row, code }));
        const { fileExpiresAt } = await repo.insertPreview(tx, {
          id,
          createdBy: actor.userId,
          fileKey,
          fileBytes: bytes.byteLength,
          rowCount: rows.length,
          branchIds: [...branchIds].sort(),
          valid,
          duplicate,
          invalid,
          errors: stored,
        });
        await enqueue(
          tx,
          { tenantId, type: 'customer.file_purge', version: 1, data: { kind: 'import', id } },
          undefined,
          { jobId: uuidv5(`${id}/purge`, uuidv5.URL) },
        );
        return {
          id,
          status: 'previewed' as const,
          rowCount: rows.length,
          valid,
          duplicate,
          invalid,
          errors,
          fileExpiresAt,
        };
      });
    } catch (error) {
      // Best effort: the purge job was never committed, so nothing else would remove the file.
      await this.storage.deleteObject(tenantId, fileKey).catch(() => undefined);
      throw error;
    }
  }

  async status(actor: Actor, id: string): Promise<shared.CustomerImportStatus> {
    const row = await withTenant(actor.tenantId, (tx) => repo.statusOf(tx, id, actor.userId));
    if (row === undefined) throw notFound();
    return shared.customerImportStatusSchema.parse(row);
  }

  async confirm(actor: Actor, id: string): Promise<shared.CustomerImportStatus> {
    await confirmRun(actor, id, 'create');
    return this.status(actor, id);
  }
}

/** Starts the creator's previewed import and its job; already confirmed is a no-op. */
export async function confirmRun(actor: Actor, id: string, kind: repo.ImportKind): Promise<void> {
  await runningOnce(() =>
    withTenant(actor.tenantId, async (tx) => void (await confirmIn(tx, actor, id, kind))),
  );
}

/** One running import per spa: the second one answers 409. */
export async function runningOnce<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (isConstraintViolation(error, 'customer_imports_one_running'))
      throw new AppException(409, CODES.IMPORT_IN_PROGRESS);
    throw error;
  }
}

/** False when it was confirmed before. */
export async function confirmIn(
  tx: Tx,
  actor: Actor,
  id: string,
  kind: repo.ImportKind,
): Promise<boolean> {
  const row = await repo.lockForConfirm(tx, id, actor.userId, kind);
  if (row === undefined) throw notFound();

  // ADR 0003 M6 (S15-06a): customer.import is usable only at all; branch counts as not granted.
  const scope = scopeIn(await permissionsOf(tx, actor.userId), 'customer.import');
  if (scope === undefined || !scope.all) throw new AppException(403, PERMISSION_DENIED);

  if (row.status === 'running' || row.status === 'completed' || row.status === 'failed')
    return false;
  if (row.expired) throw importExpired();
  if ((await repo.countConfirmationsToday(tx)) >= 3) throw limitReached();

  await repo.confirmImport(tx, id, actor.userId);
  await enqueue(
    tx,
    { tenantId: actor.tenantId, type: 'customer.import', version: 1, data: { importId: id } },
    undefined,
    { jobId: uuidv5(`${id}/run`, uuidv5.URL) },
  );
  return true;
}
