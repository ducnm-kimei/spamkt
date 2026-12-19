// S8-08a: receipt/disposal orchestration, idempotency and audit share one tenant transaction.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as access from './inventory-access.js';
import { requireInventoryEnabled } from './inventory-scope.js';
import * as ledger from './stock-ledger.repository.js';
import * as warehouses from './warehouses.repository.js';

type Actor = access.Actor;
type ParsedPostBody = {
  warehouseId: string;
  destWarehouseId?: string | undefined;
  appointmentId?: string | undefined;
  reasonCode?: string | undefined;
  note?: string | undefined;
  lines: {
    productId: string;
    enteredUnit?: string | undefined;
    enteredQuantity?: string | undefined;
    countedQuantity?: string | undefined;
    lotCode?: string | undefined;
    expiryDate?: string | undefined;
    unitCostVnd?: number | null | undefined;
  }[];
};
const C = shared.INVENTORY_ERROR_CODES;
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
export const parse = <T extends z.ZodType>(schema: T, raw: unknown): z.output<T> => {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  if (result.error.issues.some((issue) => issue.message === 'lot code reserved'))
    throw new AppException(422, C.LOT_CODE_RESERVED);
  if (result.error.issues.some((issue) => issue.message === 'lot code too long'))
    throw new AppException(422, C.LOT_CODE_TOO_LONG);
  const quantityOnly = result.error.issues.every(
    (issue) =>
      issue.path.length === 3 &&
      issue.path[0] === 'lines' &&
      typeof issue.path[1] === 'number' &&
      issue.path[2] === 'enteredQuantity',
  );
  throw quantityOnly ? new AppException(422, C.QUANTITY_INVALID) : badRequest();
};
export const mapped = (error: unknown): never => {
  let lineNo: number | undefined;
  if (
    access.hasPgError(error, '23514', (e) => {
      if (e.constraint !== 'stock_balances_quantity_nonneg') return false;
      const match = typeof e.detail === 'string' ? /^line_no=(\d+)$/.exec(e.detail) : null;
      const parsed = match ? Number(match[1]) : undefined;
      if (
        parsed !== undefined &&
        Number.isSafeInteger(parsed) &&
        parsed >= 1 &&
        parsed <= shared.STOCK_LINES_MAX
      )
        lineNo = parsed;
      return true;
    })
  )
    throw new AppException(409, C.INSUFFICIENT_STOCK, undefined, {}, undefined, lineNo);
  if (access.hasPgError(error, '23514', (e) => e.constraint === 'stock_lots_expiry_match'))
    throw new AppException(409, C.LOT_EXPIRY_MISMATCH);
  if (access.hasPgError(error, '23514', (e) => e.constraint === 'stock_lots_cost_match'))
    throw new AppException(409, C.LOT_COST_MISMATCH);
  if (access.hasPgError(error, '23505', (e) => e.constraint === 'stock_documents_idempotency_key'))
    throw new AppException(409, C.IDEMPOTENCY_KEY_REUSED);
  if (
    access.hasPgError(
      error,
      '23505',
      (e) =>
        e.constraint === 'stock_documents_reverses_key' ||
        e.constraint === 'stock_movements_reverses_key',
    )
  )
    throw new AppException(409, C.ALREADY_REVERSED);
  throw error;
};
function requestHash(
  userId: string,
  kind: 'receipt' | 'disposal' | 'stocktake' | 'transfer',
  b: {
    warehouseId: string;
    destWarehouseId?: string | undefined;
    reasonCode?: string | undefined;
    note?: string | undefined;
    lines: readonly {
      productId: string;
      enteredUnit?: string | undefined;
      enteredQuantity?: string | undefined;
      countedQuantity?: string | undefined;
      lotCode?: string | undefined;
      expiryDate?: string | undefined;
      unitCostVnd?: number | null | undefined;
    }[];
  },
) {
  const canonical = {
    u: userId.toLowerCase(),
    k: kind,
    w: b.warehouseId.toLowerCase(),
    d: b.destWarehouseId?.toLowerCase() ?? null,
    r: b.reasonCode ?? null,
    n: b.note ?? null,
    l: b.lines.map((line) => [
      line.productId.toLowerCase(),
      line.enteredUnit ?? null,
      line.enteredQuantity ?? line.countedQuantity ?? null,
      line.lotCode ?? '',
      line.expiryDate ?? null,
      line.unitCostVnd ?? null,
    ]),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

@Injectable()
export class StockDocumentsService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}
  post(actor: Actor, raw: unknown, rawKey: unknown, context?: AuditContext) {
    return access
      .inventoryTx(actor, async (tx, permissions) => {
        if (shared.scopeOf(permissions, 'inventory.manage') === undefined)
          throw new AppException(403, PERMISSION_DENIED);
        await requireInventoryEnabled(tx);
        if (typeof rawKey !== 'string' || !/^[\x21-\x7e]{1,100}$/.test(rawKey)) throw badRequest();
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw badRequest();
        const { kind, ...rest } = raw as Record<string, unknown>;
        if (
          kind !== 'receipt' &&
          kind !== 'disposal' &&
          kind !== 'stocktake' &&
          kind !== 'transfer'
        )
          throw badRequest();
        if (
          kind === 'transfer' &&
          typeof rest.warehouseId === 'string' &&
          typeof rest.destWarehouseId === 'string' &&
          rest.warehouseId.toLowerCase() === rest.destWarehouseId.toLowerCase()
        )
          throw new AppException(422, C.TRANSFER_SAME_WAREHOUSE);
        const b: ParsedPostBody =
          kind === 'receipt'
            ? parse(shared.stockReceiptBodySchema, rest)
            : kind === 'stocktake'
              ? parse(shared.stockStocktakeBodySchema, rest)
              : kind === 'transfer'
                ? parse(shared.stockTransferBodySchema, rest)
                : parse(shared.stockDocumentBodySchema, rest);
        const costCov = access.costCoverage(permissions);
        const hasCostInput =
          kind === 'receipt' && b.lines.some((line) => line.unitCostVnd !== undefined);
        if (hasCostInput && costCov === null) throw new AppException(403, PERMISSION_DENIED);
        if ('appointmentId' in b && b.appointmentId !== undefined) throw badRequest();
        const coverage = access.coverageOf(permissions, ['inventory.manage']);
        const warehouse = await warehouses.findWarehouse(tx, b.warehouseId, coverage);
        if (!warehouse) throw scopedNotFound();
        if (hasCostInput && costCov !== null && !access.covers(costCov, warehouse.branchId))
          throw new AppException(403, PERMISSION_DENIED);
        if (
          kind === 'transfer' &&
          !(await warehouses.findWarehouse(tx, b.destWarehouseId!, coverage))
        )
          throw scopedNotFound();
        if (kind === 'stocktake') {
          const seen = new Set<string>();
          for (const line of b.lines) {
            const pair = `${line.productId.toLowerCase()}:${line.lotCode ?? ''}`;
            if (seen.has(pair)) throw badRequest();
            seen.add(pair);
          }
        }
        const hash = requestHash(actor.userId, kind, b);
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${actor.tenantId + ':stock-doc:' + rawKey}, 0))`,
        );
        const prior = await ledger.findByIdempotencyKey(tx, rawKey);
        if (prior) {
          if (prior.requestHash !== hash) throw new AppException(409, C.IDEMPOTENCY_KEY_REUSED);
          const document = await ledger.readDocument(tx, prior.id, undefined, costCov);
          if (!document) throw new Error('stock document replay target missing');
          return { document, replayed: true };
        }
        const lines: ledger.LedgerLine[] =
          kind === 'stocktake'
            ? b.lines.map((line, index) => ({
                lineNo: index + 1,
                kind: 'stocktake',
                warehouseId: b.warehouseId,
                productId: line.productId,
                enteredQuantity: line.countedQuantity!,
                lotCode: line.lotCode ?? '',
                expiryDate: line.expiryDate ?? null,
                countedQuantity: line.countedQuantity!,
              }))
            : kind === 'transfer'
              ? b.lines.flatMap((line, index) =>
                  (['transfer_out', 'transfer_in'] as const).map((movementKind) => ({
                    lineNo: index + 1,
                    kind: movementKind,
                    warehouseId:
                      movementKind === 'transfer_out' ? b.warehouseId : b.destWarehouseId!,
                    productId: line.productId,
                    enteredUnit: line.enteredUnit!,
                    enteredQuantity: line.enteredQuantity!,
                    lotCode: line.lotCode ?? '',
                    expiryDate: line.expiryDate ?? null,
                  })),
                )
              : b.lines.map((line, index) => ({
                  lineNo: index + 1,
                  kind,
                  warehouseId: b.warehouseId,
                  productId: line.productId,
                  enteredUnit: line.enteredUnit!,
                  enteredQuantity: line.enteredQuantity!,
                  lotCode: line.lotCode ?? '',
                  expiryDate: line.expiryDate ?? null,
                  ...(kind === 'receipt' ? { unitCostVnd: line.unitCostVnd ?? null } : {}),
                }));
        const documentId = await ledger.postDocument(tx, {
          kind,
          source: 'manual',
          warehouseId: b.warehouseId,
          destWarehouseId: kind === 'transfer' ? b.destWarehouseId! : null,
          actorUserId: actor.userId,
          idempotencyKey: rawKey,
          requestHash: hash,
          reasonCode: b.reasonCode ?? null,
          note: b.note ?? null,
          lines,
        });
        const document = await ledger.readDocument(tx, documentId, undefined, costCov);
        if (!document) throw new Error('posted stock document missing');
        await this.audit.record(tx, {
          action: 'inventory.document_posted',
          actor: { kind: 'user', id: actor.userId },
          objectId: document.id,
          after: {
            documentId: document.id,
            kind,
            source: 'manual',
            lineCount: document.lines.length,
            warehouseIds: [
              b.warehouseId.toLowerCase(),
              ...(kind === 'transfer' ? [b.destWarehouseId!.toLowerCase()] : []),
            ],
          },
          ...(context === undefined ? {} : { context }),
        });
        return { document, replayed: false };
      })
      .catch(mapped);
  }

  reverse(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    return access
      .inventoryTx(actor, async (tx, permissions) => {
        if (shared.scopeOf(permissions, 'inventory.manage') === undefined)
          throw new AppException(403, PERMISSION_DENIED);
        await requireInventoryEnabled(tx);
        if (!access.isUuid(id)) throw scopedNotFound();
        const b = parse(shared.stockReversalBodySchema, raw);
        const original = await ledger.readDocument(tx, id);
        if (!original) throw scopedNotFound();
        const coverage = access.coverageOf(permissions, ['inventory.manage']);
        if (!(await warehouses.findWarehouse(tx, original.warehouseId, coverage)))
          throw scopedNotFound();
        if (
          original.destWarehouseId &&
          !(await warehouses.findWarehouse(tx, original.destWarehouseId, coverage))
        )
          throw scopedNotFound();
        if (
          original.kind === 'reversal' ||
          original.kind === 'sale_issue' ||
          original.source === 'purchase_receipt' ||
          original.lines.length === 0
        )
          throw new AppException(409, C.REVERSAL_NOT_ALLOWED);

        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${actor.tenantId + ':stock-reversal:' + original.id}, 0))`,
        );
        const existing = await access.rowsOf<{ one: number }>(
          tx,
          sql`SELECT 1 AS one FROM stock_documents
            WHERE reverses_document_id = ${original.id}::uuid LIMIT 1`,
        );
        if (existing.length > 0) throw new AppException(409, C.ALREADY_REVERSED);

        const reversalId = await ledger.postReversal(tx, {
          original,
          actorUserId: actor.userId,
          reasonCode: b.reasonCode ?? null,
          note: b.note ?? null,
        });
        const document = await ledger.readDocument(
          tx,
          reversalId,
          undefined,
          access.costCoverage(permissions),
        );
        if (!document) throw new Error('posted stock reversal missing');
        const warehouseIds = [...new Set(document.lines.map((line) => line.warehouseId))].sort();
        await this.audit.record(tx, {
          action: 'inventory.document_posted',
          actor: { kind: 'user', id: actor.userId },
          objectId: document.id,
          after: {
            documentId: document.id,
            kind: 'reversal',
            source: 'manual',
            lineCount: document.lines.length,
            warehouseIds,
          },
          ...(context === undefined ? {} : { context }),
        });
        await this.audit.record(tx, {
          action: 'inventory.document_reversed',
          actor: { kind: 'user', id: actor.userId },
          objectId: original.id,
          after: { documentId: original.id, reversalId: document.id },
          ...(context === undefined ? {} : { context }),
        });
        return document;
      })
      .catch(mapped);
  }
}
