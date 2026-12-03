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
const C = shared.INVENTORY_ERROR_CODES;
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
const parse = <T extends z.ZodType>(schema: T, raw: unknown): z.output<T> => {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const quantityOnly = result.error.issues.every(
    (issue) =>
      issue.path.length === 3 &&
      issue.path[0] === 'lines' &&
      typeof issue.path[1] === 'number' &&
      issue.path[2] === 'enteredQuantity',
  );
  throw quantityOnly ? new AppException(422, C.QUANTITY_INVALID) : badRequest();
};
const mapped = (error: unknown): never => {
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
  if (access.hasPgError(error, '23505', (e) => e.constraint === 'stock_documents_idempotency_key'))
    throw new AppException(409, C.IDEMPOTENCY_KEY_REUSED);
  throw error;
};
function requestHash(
  userId: string,
  kind: 'receipt' | 'disposal',
  b: z.output<typeof shared.stockDocumentBodySchema>,
) {
  const canonical = {
    u: userId.toLowerCase(),
    k: kind,
    w: b.warehouseId.toLowerCase(),
    r: b.reasonCode ?? null,
    n: b.note ?? null,
    l: b.lines.map((line) => [
      line.productId.toLowerCase(),
      line.enteredUnit,
      line.enteredQuantity,
      line.lotCode ?? '',
      line.expiryDate ?? null,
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
        if (kind !== 'receipt' && kind !== 'disposal') throw badRequest();
        const b = parse(shared.stockDocumentBodySchema, rest);
        if (b.appointmentId !== undefined) throw badRequest();
        const coverage = access.coverageOf(permissions, ['inventory.manage']);
        if (!(await warehouses.findWarehouse(tx, b.warehouseId, coverage))) throw scopedNotFound();
        const hash = requestHash(actor.userId, kind, b);
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${actor.tenantId + ':stock-doc:' + rawKey}, 0))`,
        );
        const prior = await ledger.findByIdempotencyKey(tx, rawKey);
        if (prior) {
          if (prior.requestHash !== hash) throw new AppException(409, C.IDEMPOTENCY_KEY_REUSED);
          const document = await ledger.readDocument(tx, prior.id);
          if (!document) throw new Error('stock document replay target missing');
          return { document, replayed: true };
        }
        const documentId = await ledger.postDocument(tx, {
          kind,
          source: 'manual',
          warehouseId: b.warehouseId,
          destWarehouseId: null,
          actorUserId: actor.userId,
          idempotencyKey: rawKey,
          requestHash: hash,
          reasonCode: b.reasonCode ?? null,
          note: b.note ?? null,
          lines: b.lines.map((line, index) => ({
            lineNo: index + 1,
            kind,
            warehouseId: b.warehouseId,
            productId: line.productId,
            enteredUnit: line.enteredUnit,
            enteredQuantity: line.enteredQuantity,
            lotCode: line.lotCode ?? '',
            expiryDate: line.expiryDate ?? null,
          })),
        });
        const document = await ledger.readDocument(tx, documentId);
        if (!document) throw new Error('posted stock document missing');
        await this.audit.record(tx, {
          action: 'inventory.document_posted',
          actor: { kind: 'user', id: actor.userId },
          objectId: document.id,
          after: {
            documentId: document.id,
            kind,
            source: 'manual',
            lineCount: b.lines.length,
            warehouseIds: [b.warehouseId.toLowerCase()],
          },
          ...(context === undefined ? {} : { context }),
        });
        return { document, replayed: false };
      })
      .catch(mapped);
  }
}
