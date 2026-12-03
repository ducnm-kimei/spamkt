import { Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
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
@Injectable()
export class PurchaseOrdersService {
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
}
