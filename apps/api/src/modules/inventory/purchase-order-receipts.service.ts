import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as access from './inventory-access.js';
import { requireInventoryEnabled } from './inventory-scope.js';
import * as orders from './purchase-orders.repository.js';
import { mapped, parse } from './stock-documents.service.js';
import * as ledger from './stock-ledger.repository.js';
import * as warehouses from './warehouses.repository.js';

const C = shared.INVENTORY_ERROR_CODES;
@Injectable()
export class PurchaseOrderReceiptsService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}
  lookupLot(
    actor: access.Actor,
    id: string,
    raw: unknown,
  ): Promise<shared.PurchaseOrderReceiptLot> {
    return access
      .inventoryTx(actor, async (tx, p) => {
        if (shared.scopeOf(p, 'inventory.manage') === undefined)
          throw new AppException(403, PERMISSION_DENIED);
        await requireInventoryEnabled(tx);
        const query = parse(shared.purchaseOrderReceiptLotQuerySchema, raw);
        const cov = access.coverageOf(p, ['inventory.manage']);
        const order = await orders.findOrder(tx, id, cov);
        if (!order) throw scopedNotFound();
        const lot = await orders.readReceiptLot(tx, order.id, cov, query);
        if (!lot) throw scopedNotFound();
        if (!shared.PURCHASE_ORDER_RECEIVABLE.some((status) => status === order.status))
          throw new AppException(409, C.INVALID_TRANSITION);
        if (lot.warehouseStatus === 'archived') throw new AppException(422, C.WAREHOUSE_ARCHIVED);
        if (lot.productStatus === 'archived') throw new AppException(422, C.PRODUCT_ARCHIVED);
        return shared.purchaseOrderReceiptLotSchema.parse({
          exists: lot.exists,
          expiryDate: lot.expiryDate,
        });
      })
      .catch(mapped);
  }
  receive(actor: access.Actor, id: string, raw: unknown, rawKey: unknown, context?: AuditContext) {
    return access
      .inventoryTx(actor, async (tx, p) => {
        if (shared.scopeOf(p, 'inventory.manage') === undefined)
          throw new AppException(403, PERMISSION_DENIED);
        await requireInventoryEnabled(tx);
        if (typeof rawKey !== 'string' || !/^[\x21-\x7e]{1,100}$/.test(rawKey))
          throw access.badRequest();
        const body = parse(shared.purchaseOrderReceiptBodySchema, raw);
        const costCov = access.costCoverage(p);
        const hasCostInput = body.lines.some((line) => line.unitCostVnd !== undefined);
        if (hasCostInput && costCov === null) throw new AppException(403, PERMISSION_DENIED);
        const cov = access.coverageOf(p, ['inventory.manage']);
        const order = await orders.findOrder(tx, id, cov, true);
        if (!order) throw scopedNotFound();
        const warehouse = await warehouses.findWarehouse(tx, order.warehouseId, cov);
        if (!warehouse) throw scopedNotFound();
        if (hasCostInput && costCov !== null && !access.covers(costCov, warehouse.branchId))
          throw new AppException(403, PERMISSION_DENIED);
        const locked = await orders.lockLines(tx, order.id);
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${actor.tenantId + ':stock-doc:' + rawKey}, 0))`,
        );
        const hash = createHash('sha256')
          .update(
            JSON.stringify({
              u: actor.userId.toLowerCase(),
              k: 'po_receipt',
              o: order.id.toLowerCase(),
              n: body.note ?? null,
              l: body.lines.map((line) => [
                line.lineId.toLowerCase(),
                line.enteredUnit,
                line.enteredQuantity,
                line.lotCode ?? '',
                line.expiryDate ?? null,
                line.unitCostVnd ?? null,
              ]),
            }),
          )
          .digest('hex');
        const prior = await ledger.findByIdempotencyKey(tx, rawKey);
        if (prior) {
          if (prior.requestHash !== hash) throw new AppException(409, C.IDEMPOTENCY_KEY_REUSED);
          const document = await ledger.readDocument(tx, prior.id, undefined, costCov);
          if (!document) throw new Error('purchase receipt replay target missing');
          return { document, order: await orders.readOrder(tx, order), replayed: true };
        }
        if (!shared.PURCHASE_ORDER_RECEIVABLE.some((status) => status === order.status))
          throw new AppException(409, C.INVALID_TRANSITION);
        const byId = new Map(locked.map((line) => [line.id, line]));
        const lines: ledger.LedgerLine[] = body.lines.map((line, i) => {
          const poLine = byId.get(line.lineId.toLowerCase());
          if (!poLine) throw scopedNotFound();
          return {
            lineNo: i + 1,
            kind: 'receipt',
            warehouseId: order.warehouseId,
            productId: poLine.productId,
            enteredUnit: line.enteredUnit,
            enteredQuantity: line.enteredQuantity,
            lotCode: line.lotCode ?? '',
            expiryDate: line.expiryDate ?? null,
            unitCostVnd: line.unitCostVnd ?? null,
            purchaseOrderLineId: poLine.id,
          };
        });
        const documentId = await ledger.postDocument(tx, {
          kind: 'receipt',
          source: 'purchase_receipt',
          warehouseId: order.warehouseId,
          destWarehouseId: null,
          actorUserId: actor.userId,
          idempotencyKey: rawKey,
          requestHash: hash,
          reasonCode: null,
          note: body.note ?? null,
          lines,
        });
        for (const total of await orders.movementTotals(tx, documentId))
          if (!(await orders.addReceived(tx, total.lineId, total.quantity)))
            throw new AppException(422, C.RECEIVE_EXCEEDS_ORDERED);
        const { status } = await orders.finishReceipt(tx, order.id);
        const document = await ledger.readDocument(tx, documentId, undefined, costCov);
        if (!document) throw new Error('posted purchase receipt missing');
        await this.audit.record(tx, {
          action: 'inventory.document_posted',
          actor: { kind: 'user', id: actor.userId },
          objectId: documentId,
          after: {
            documentId,
            kind: 'receipt',
            source: 'purchase_receipt',
            lineCount: document.lines.length,
            warehouseIds: [order.warehouseId],
          },
          ...(context === undefined ? {} : { context }),
        });
        await this.audit.record(tx, {
          action: 'inventory.purchase_order_received',
          actor: { kind: 'user', id: actor.userId },
          objectId: order.id,
          after: {
            purchaseOrderId: order.id,
            documentId,
            lineCount: document.lines.length,
            status,
          },
          ...(context === undefined ? {} : { context }),
        });
        return {
          document,
          order: await orders.readOrder(tx, (await orders.findOrder(tx, order.id, cov))!),
          replayed: false,
        };
      })
      .catch((error: unknown) => {
        if (
          access.hasPgError(
            error,
            '23514',
            (e) => e.constraint === 'purchase_order_lines_received_quantity_range',
          )
        )
          throw new AppException(422, C.RECEIVE_EXCEEDS_ORDERED);
        return mapped(error);
      });
  }
}
