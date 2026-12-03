import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as access from './inventory-access.js';
import { requireInventoryEnabled } from './inventory-scope.js';
import * as repo from './purchase-orders.repository.js';
import { findWarehouse } from './warehouses.repository.js';

const listSchema = z.object({
  status: z.enum(shared.PURCHASE_ORDER_STATUSES).optional(),
  supplierId: z.uuid().optional(),
  warehouseId: z.uuid().optional(),
});
const C = shared.INVENTORY_ERROR_CODES;
function parsed<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const quantityOnly = result.error.issues.every(
    (issue) =>
      issue.path.length === 3 &&
      issue.path[0] === 'lines' &&
      typeof issue.path[1] === 'number' &&
      issue.path[2] === 'enteredQuantity',
  );
  throw quantityOnly ? new AppException(422, C.QUANTITY_INVALID) : access.badRequest();
}
@Injectable()
export class PurchaseOrdersService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}
  list(actor: access.Actor, raw: unknown) {
    return access.inventoryTx(actor, async (tx, p) => {
      access.requireReader(p);
      await requireInventoryEnabled(tx);
      const query = listSchema.safeParse(raw);
      if (!query.success) throw access.badRequest();
      const paging = access.parsePage(raw as Record<string, unknown>);
      const cov = access.coverageOf(p, ['inventory.view', 'inventory.manage']);
      if (query.data.warehouseId && !(await findWarehouse(tx, query.data.warehouseId, cov)))
        throw scopedNotFound();
      return shared.purchaseOrderPageSchema.parse(
        access.pageOf(await repo.listOrders(tx, cov, { ...query.data, ...paging }), paging.limit),
      );
    });
  }
  get(actor: access.Actor, id: string) {
    return access.inventoryTx(actor, async (tx, p) => {
      access.requireReader(p);
      await requireInventoryEnabled(tx);
      const cov = access.coverageOf(p, ['inventory.view', 'inventory.manage']);
      const row = await repo.findOrder(tx, id, cov);
      if (!row) throw scopedNotFound();
      return shared.purchaseOrderSchema.parse(await repo.readOrder(tx, row));
    });
  }
  create(actor: access.Actor, raw: unknown, context?: AuditContext) {
    return this.write(actor, async (tx, cov) => {
      const b = parsed(shared.purchaseOrderCreateSchema, raw);
      await this.references(tx, cov, b.warehouseId, b.supplierId);
      const lines = await this.lines(tx, b.lines);
      const id = await repo.insertOrder(tx, {
        supplierId: b.supplierId,
        warehouseId: b.warehouseId,
        note: b.note ?? null,
        userId: actor.userId,
      });
      await repo.insertLines(tx, id, b.warehouseId, lines);
      return this.changed(tx, actor, id, cov, 'create', context);
    });
  }
  update(actor: access.Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.write(actor, async (tx, cov) => {
      const b = parsed(shared.purchaseOrderUpdateSchema, raw);
      const row = await repo.findOrder(tx, id, cov, true);
      if (!row) throw scopedNotFound();
      if (row.version !== b.expectedVersion) throw new AppException(409, C.VERSION_CONFLICT);
      if (row.status !== 'draft') throw new AppException(409, C.PURCHASE_ORDER_NOT_EDITABLE);
      // Immutable references may be archived after creation; findOrder already checked coverage.
      if (b.lines !== undefined) {
        const lines = await this.lines(tx, b.lines);
        await repo.deleteLines(tx, row.id);
        await repo.insertLines(tx, row.id, row.warehouseId, lines);
      }
      if (
        !(await repo.updateDraft(tx, row.id, b.expectedVersion, {
          set: b.note !== undefined,
          value: b.note ?? null,
        }))
      )
        throw new AppException(409, C.VERSION_CONFLICT);
      return this.changed(tx, actor, row.id, cov, 'update', context);
    });
  }
  approve(actor: access.Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.transition(actor, id, 'approve', raw, context);
  }
  cancel(actor: access.Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.transition(actor, id, 'cancel', raw, context);
  }
  close(actor: access.Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.transition(actor, id, 'close', raw, context);
  }
  private transition(
    actor: access.Actor,
    id: string,
    action: shared.PurchaseOrderAction,
    raw: unknown,
    context?: AuditContext,
  ) {
    return access.inventoryTx(actor, async (tx, p) => {
      if (shared.scopeOf(p, 'inventory.manage') === undefined)
        throw new AppException(403, PERMISSION_DENIED);
      await requireInventoryEnabled(tx);
      const b =
        action === 'approve'
          ? parsed(shared.purchaseOrderApproveSchema, raw)
          : parsed(shared.purchaseOrderReasonSchema, raw);
      const cov = access.coverageOf(p, ['inventory.manage']);
      const row = await repo.findOrder(tx, id, cov, true);
      if (!row) throw scopedNotFound();
      if (b.expectedVersion !== undefined && row.version !== b.expectedVersion)
        throw new AppException(409, C.VERSION_CONFLICT);
      if (shared.purchaseOrderTransition(row.status, action) === undefined)
        throw new AppException(409, C.INVALID_TRANSITION);
      if (action === 'approve') {
        if ((await repo.countLines(tx, row.id)) === 0)
          throw new AppException(409, C.INVALID_TRANSITION);
        if (
          (await repo.requiresSecondApprover(tx)) &&
          actor.userId.toLowerCase() === row.createdBy.toLowerCase()
        )
          throw new AppException(403, C.SECOND_APPROVER_REQUIRED);
      }
      if (
        !(await repo.applyTransition(
          tx,
          row.id,
          row.version,
          action,
          actor.userId,
          'reason' in b ? b.reason : undefined,
        ))
      )
        throw new AppException(409, C.VERSION_CONFLICT);
      await this.audit.record(tx, {
        action: 'inventory.purchase_order_changed',
        actor: { kind: 'user', id: actor.userId },
        objectId: row.id,
        after: { action },
        ...(context ? { context } : {}),
      });
      return shared.purchaseOrderSchema.parse(
        await repo.readOrder(tx, (await repo.findOrder(tx, row.id, cov))!),
      );
    });
  }
  private write<T>(actor: access.Actor, fn: (tx: Tx, cov: access.Coverage) => Promise<T>) {
    return access.inventoryTx(actor, async (tx, p) => {
      if (shared.scopeOf(p, 'inventory.manage') === undefined)
        throw new AppException(403, PERMISSION_DENIED);
      await requireInventoryEnabled(tx);
      return fn(tx, access.coverageOf(p, ['inventory.manage']));
    });
  }
  private async references(tx: Tx, cov: access.Coverage, warehouseId: string, supplierId: string) {
    if (!(await findWarehouse(tx, warehouseId, cov))) throw scopedNotFound();
    const warehouse = await repo.lockWarehouse(tx, warehouseId);
    if (!warehouse) throw scopedNotFound();
    if (warehouse.status === 'archived') throw new AppException(422, C.WAREHOUSE_ARCHIVED);
    const supplier = await repo.lockSupplier(tx, supplierId);
    if (!supplier) throw scopedNotFound();
    if (supplier.status === 'archived') throw new AppException(422, C.SUPPLIER_ARCHIVED);
  }
  private async lines(
    tx: Tx,
    lines: z.infer<typeof shared.purchaseOrderCreateSchema>['lines'],
  ): Promise<repo.DraftLine[]> {
    const ids = lines.map((line) => line.productId.toLowerCase());
    const { products, units } = await repo.lockProducts(tx, ids);
    if (products.length !== ids.length) throw scopedNotFound();
    if (products.some((p) => p.status === 'archived'))
      throw new AppException(422, C.PRODUCT_ARCHIVED);
    const baseUnits = new Map(products.map((p) => [p.id, p.baseUnit]));
    const factors = new Map(units.map((u) => [`${u.productId}:${u.name}`, u.factor]));
    return lines.map((line) => {
      const productId = line.productId.toLowerCase();
      const factor =
        line.enteredUnit === baseUnits.get(productId)
          ? '1'
          : factors.get(`${productId}:${line.enteredUnit}`);
      if (factor === undefined) throw new AppException(422, C.QUANTITY_INVALID);
      const converted = shared.convertToBaseQuantity(line.enteredQuantity, factor);
      if (!converted.ok) throw new AppException(422, C.QUANTITY_INVALID);
      return {
        productId,
        orderedUnit: line.enteredUnit,
        orderedUnitFactor: factor,
        orderedEnteredQuantity: line.enteredQuantity,
        orderedQuantity: converted.quantity,
      };
    });
  }
  private async changed(
    tx: Tx,
    actor: access.Actor,
    objectId: string,
    cov: access.Coverage,
    action: 'create' | 'update',
    context?: AuditContext,
  ) {
    await this.audit.record(tx, {
      action: 'inventory.purchase_order_changed',
      actor: { kind: 'user', id: actor.userId },
      objectId,
      after: { action },
      ...(context ? { context } : {}),
    });
    return shared.purchaseOrderSchema.parse(
      await repo.readOrder(tx, (await repo.findOrder(tx, objectId, cov))!),
    );
  }
}
