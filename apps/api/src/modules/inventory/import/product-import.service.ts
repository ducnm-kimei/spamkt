// S25-04c; erd.md decision 95; CLAUDE.md invariants 1, 2, 7, 8, 9. Product catalogue import with
// opening stock: preview (file stored, only the import row and the purge job written), creator-only
// confirm (ONE transaction: products, then opening-stock receipts through the ledger). Gate:
// inventory.manage at scope `all`, re-read in the tenant transaction. No code, name, lot or cell
// text in a log, audit or answer: only counts. `stock_balances` is never written here (the ledger
// does it from movements).
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { enqueue } from '../../../platform/queue/index.js';
import { ImportStorage } from '../../../platform/storage/import-storage.js';
import { XlsxError } from '../../../platform/xlsx/errors.js';
import { readXlsx, type XlsxRow } from '../../../platform/xlsx/read.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { buildNameMap } from '../../customer/import/import-rows.js';
import { xlsxDetail } from '../../customer/import/import.service.js';
import * as access from '../inventory-access.js';
import { requireInventoryEnabled } from '../inventory-scope.js';
import { updateProduct } from '../products.repository.js';
import { mapped } from '../stock-documents.service.js';
import type { LedgerLine } from '../stock-ledger.repository.js';
import { postOrReplay, requestHash } from '../stock-post.js';
import * as repo from './product-import.repository.js';
import {
  documentKeyOf,
  planProductImport,
  type ProductImportContext,
  type ProductImportPlan,
  productCodesOf,
} from './product-import-rows.js';

type Actor = access.Actor;
type ImportRow = shared.ProductImportStatus & {
  fileKey: string;
  contentSha256: string;
  fileDeleted: boolean;
  expired: boolean;
};
const CODES = {
  ...shared.CUSTOMER_IMPORT_ERROR_CODES,
  ...shared.PRODUCT_IMPORT_ERROR_CODES,
  ...shared.INVENTORY_ERROR_CODES,
};
const notFound = () => new AppException(404, shared.API_ERROR_CODES.NOT_FOUND);
const ISO = (column: string) =>
  sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

/** The creator's row (SQL names only granted columns); 404 when absent, not theirs or malformed. */
async function loadImport(tx: Tx, id: string, createdBy: string, lock?: 'update') {
  if (!access.isUuid(id)) throw notFound();
  const rows = await access.rowsOf<ImportRow>(
    tx,
    sql`SELECT id::text AS "id", status, row_count AS "rowCount", preview AS "summary",
      processed_rows AS "processedRows", created_count AS "created", updated_count AS "updated",
      document_count AS "documents", stock_line_count AS "stockLines",
      invalid_count AS "invalid", errors,
      ${ISO('created_at')} AS "createdAt", ${ISO('confirmed_at')} AS "confirmedAt",
      ${ISO('completed_at')} AS "completedAt", ${ISO('file_expires_at')} AS "fileExpiresAt",
      file_key AS "fileKey", content_sha256 AS "contentSha256",
      file_deleted_at IS NOT NULL AS "fileDeleted",
      (status = 'expired' OR file_expires_at <= now()) AS "expired"
    FROM product_imports WHERE id = ${id}::uuid AND created_by = ${createdBy}::uuid
    ${lock === 'update' ? sql`FOR UPDATE` : sql``}`,
  );
  if (rows[0] === undefined) throw notFound();
  return rows[0];
}

const toStatus = (row: ImportRow) => z.object(shared.productImportStatusSchema.shape).parse(row);

const firstErrors = (entries: ProductImportPlan['entries']) =>
  entries
    .flatMap(({ row, code }) => (code === undefined ? [] : [{ row, code }]))
    .slice(0, shared.PRODUCT_IMPORT_ERRORS_MAX);

/** The ledger's and the catalogue's own errors first, then the two unique keys of this import. */
function mapError(error: unknown): never {
  try {
    mapped(error);
  } catch (known) {
    if (known !== error) throw known;
  }
  if (access.hasPgError(error, '23505', (e) => e.constraint === 'products_tenant_code_key'))
    throw new AppException(409, CODES.PRODUCT_CODE_TAKEN);
  if (
    access.hasPgError(error, '23505', (e) => e.constraint === 'product_imports_content_applied_key')
  )
    throw new AppException(409, CODES.IMPORT_ALREADY_APPLIED);
  throw error;
}

const readRows = (bytes: Uint8Array): Promise<XlsxRow[]> =>
  readXlsx(bytes, { headers: shared.PRODUCT_IMPORT_HEADERS }).then(
    (read) => read.rows,
    (error: unknown) => {
      if (!(error instanceof XlsxError)) throw error;
      throw new AppException(422, CODES.IMPORT_FILE_INVALID, xlsxDetail(error));
    },
  );

/** Fresh lookups; `lock` takes the products FOR UPDATE and the warehouses FOR SHARE. */
async function contextOf(
  tx: Tx,
  p: shared.EffectivePermissions,
  rows: readonly XlsxRow[],
  lock: boolean,
): Promise<ProductImportContext> {
  const products = await repo.findProductsByKeys(tx, productCodesOf(rows), lock);
  const warehouses = await repo.listActiveWarehouses(tx, lock);
  const warehouseBranch = new Map<string, string>();
  for (const w of warehouses) if (w.branchId !== null) warehouseBranch.set(w.id, w.branchId);
  return {
    products,
    warehouses: buildNameMap(warehouses.map(({ id, name }) => ({ id, name }))),
    warehouseBranch,
    costCoverage: access.costCoverage(p),
  };
}

@Injectable()
export class ProductImportService {
  constructor(
    @Inject(ImportStorage) private readonly storage: ImportStorage,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  private run<T>(
    actor: Actor,
    fn: (tx: Tx, permissions: shared.EffectivePermissions) => Promise<T>,
  ): Promise<T> {
    return access.inventoryTx(actor, async (tx, permissions) => {
      access.requireManageAll(permissions);
      await requireInventoryEnabled(tx);
      return fn(tx, permissions);
    });
  }

  /** The same gate as the import itself (template download). */
  assertAllowed(actor: Actor): Promise<void> {
    return this.run(actor, async () => undefined);
  }

  async preview(actor: Actor, bytes: Uint8Array): Promise<shared.ProductImportPreview> {
    const { tenantId } = actor;
    const limit = async (tx: Tx) => {
      const rows = await access.rowsOf<{ n: number }>(
        tx,
        sql`SELECT count(*)::int AS "n" FROM product_imports WHERE created_at >=
          date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh'`,
      );
      if ((rows[0]?.n ?? 0) >= shared.PRODUCT_IMPORTS_PER_DAY)
        throw new AppException(409, CODES.IMPORT_LIMIT);
    };
    const rows = await readRows(bytes);
    const { plan, summary } = await this.run(actor, async (tx, permissions) => {
      await limit(tx);
      const planned = planProductImport(rows, await contextOf(tx, permissions, rows, false));
      const repeatOpeningWarehouses = (
        await repo.openingWarehouseIds(tx, [
          ...new Set(planned.documents.map((d) => d.warehouseId)),
        ])
      ).length;
      return {
        plan: planned,
        summary: shared.productImportSummarySchema.parse({
          ...planned.counts,
          repeatOpeningWarehouses,
        }),
      };
    });

    const id = uuidv7();
    const fileKey = this.storage.productImportKey(tenantId, id);
    await this.storage.putObject(tenantId, fileKey, bytes);
    try {
      return await this.run(actor, async (tx) => {
        await limit(tx);
        const errors = firstErrors(plan.entries);
        const rowCount = plan.entries.length;
        const [inserted] = await access.rowsOf<{ at: string }>(
          tx,
          sql`INSERT INTO product_imports
            (id, tenant_id, created_by, file_key, file_bytes, content_sha256, row_count, preview,
             errors, file_expires_at)
          VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${actor.userId}::uuid,
            ${fileKey}, ${bytes.byteLength}, ${plan.contentSha256}, ${rowCount},
            ${JSON.stringify(summary)}::jsonb, ${JSON.stringify(errors)}::jsonb,
            now() + interval '168 hours')
          RETURNING ${ISO('file_expires_at')} AS "at"`,
        );
        const data = { kind: 'product_import', id } as const;
        await enqueue(tx, { tenantId, type: 'customer.file_purge', version: 1, data }, undefined, {
          jobId: uuidv5(`${id}/purge`, uuidv5.URL),
        });
        return shared.productImportPreviewSchema.parse({
          id,
          status: 'previewed',
          rowCount,
          summary,
          errors,
          fileExpiresAt: inserted!.at,
        });
      });
    } catch (error) {
      // Best effort: the purge job was never committed, so nothing else would remove the file.
      await this.storage.deleteObject(tenantId, fileKey).catch(() => undefined);
      throw error;
    }
  }

  async status(actor: Actor, id: string): Promise<shared.ProductImportStatus> {
    return toStatus(await this.run(actor, (tx) => loadImport(tx, id, actor.userId)));
  }

  /** tx1 checks the row; the file is read outside any transaction; tx2 takes the tenant's import
   * lock, then the row, re-checks it, re-plans on fresh locked lookups and writes everything. */
  async confirm(actor: Actor, id: string): Promise<shared.ProductImportStatus> {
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
    return this.run(actor, async (tx, permissions) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${actor.tenantId + ':product-import'}, 0))`,
      );
      const row = await loadImport(tx, id, actor.userId, 'update');
      if (row.status === 'expired') throw expired();
      if (row.status !== 'previewed') return toStatus(row);
      if (row.expired || row.fileDeleted) throw expired();
      const applied = await access.rowsOf<{ one: number }>(
        tx,
        sql`SELECT 1 AS one FROM product_imports
        WHERE content_sha256 = ${row.contentSha256} AND status = 'completed'
          AND id <> ${id}::uuid LIMIT 1`,
      );
      if (applied.length > 0) throw new AppException(409, CODES.IMPORT_ALREADY_APPLIED);

      const plan = planProductImport(rows, await contextOf(tx, permissions, rows, true));
      if (plan.counts.valid === 0) throw new AppException(422, CODES.IMPORT_NOTHING_TO_APPLY);

      const created = await repo.insertProductsBulk(
        tx,
        actor.userId,
        plan.products.filter((p) => p.existing === undefined),
      );
      let updated = 0;
      for (const p of plan.products) {
        if (p.existing === undefined || p.next === undefined) continue;
        const { name, category, salePriceVnd } = p.next;
        const ok = await updateProduct(tx, p.existing.id, p.existing.version, {
          name,
          category,
          baseUnit: p.existing.baseUnit,
          salePriceVnd,
        });
        if (!ok) throw new AppException(409, CODES.VERSION_CONFLICT);
        updated += 1;
      }

      const byKey = new Map(plan.products.map((p) => [p.key, p]));
      for (const document of plan.documents) {
        const lines: LedgerLine[] = document.lines.map((line, index) => {
          const product = byKey.get(line.key)!;
          return {
            lineNo: index + 1,
            kind: 'receipt',
            warehouseId: document.warehouseId,
            productId: product.existing?.id ?? created.get(line.key)!,
            enteredUnit: product.baseUnit,
            enteredQuantity: line.quantity,
            lotCode: line.lotCode,
            expiryDate: line.expiryDate,
            unitCostVnd: line.unitCostVnd,
          };
        });
        const reasonCode = shared.PRODUCT_IMPORT_OPENING_REASON;
        const note = shared.PRODUCT_IMPORT_OPENING_NOTE;
        const hash = requestHash(actor.userId, 'receipt', {
          warehouseId: document.warehouseId,
          reasonCode,
          note,
          lines: lines.map((line) => ({
            productId: line.productId,
            enteredUnit: line.enteredUnit,
            enteredQuantity: line.enteredQuantity,
            lotCode: line.lotCode,
            expiryDate: line.expiryDate ?? undefined,
            unitCostVnd: line.unitCostVnd,
          })),
        });
        const posted = await postOrReplay(tx, actor.tenantId, {
          kind: 'receipt',
          source: 'manual',
          warehouseId: document.warehouseId,
          destWarehouseId: null,
          actorUserId: actor.userId,
          idempotencyKey: documentKeyOf(row.contentSha256, document.warehouseId, document.chunk),
          requestHash: hash,
          reasonCode,
          note,
          lines,
        });
        if (posted.replayed) continue;
        await this.audit.record(tx, {
          action: 'inventory.document_posted',
          actor: { kind: 'user', id: actor.userId },
          objectId: posted.documentId,
          after: {
            documentId: posted.documentId,
            kind: 'receipt',
            source: 'manual',
            lineCount: lines.length,
            warehouseIds: [document.warehouseId.toLowerCase()],
          },
        });
      }

      const counts = {
        created: created.size,
        updated,
        invalid: plan.counts.invalid,
        documents: plan.documents.length,
        stockLines: plan.lines.length,
      };
      await tx.execute(sql`UPDATE product_imports
        SET status = 'completed', confirmed_by = ${actor.userId}::uuid, confirmed_at = now(),
            processed_rows = ${row.rowCount}, created_count = ${counts.created},
            updated_count = ${counts.updated}, document_count = ${counts.documents},
            stock_line_count = ${counts.stockLines}, invalid_count = ${counts.invalid},
            errors = ${JSON.stringify(firstErrors(plan.entries))}::jsonb, completed_at = now(),
            version = version + 1, updated_at = now()
        WHERE id = ${id}::uuid AND status = 'previewed'`);
      await this.audit.record(tx, {
        action: 'inventory.product_catalog_imported',
        actor: { kind: 'user', id: actor.userId },
        objectId: id,
        after: { status: 'completed', ...counts },
      });
      return toStatus(await loadImport(tx, id, actor.userId));
    }).catch(mapError);
  }
}
