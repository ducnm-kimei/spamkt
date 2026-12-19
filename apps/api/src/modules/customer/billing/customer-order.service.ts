// S19-03a: create/cancel/list customer orders over the S19-02 repositories. One withTenant per
// call, permissions (403) before body validation (400); scoped repo refusals map to 422/409;
// audit in the same transaction with ids, counts and VND totals only (never a reason); every
// returned cancel reason is masked (stored raw). Nothing logged.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { type AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import {
  type Coverage,
  coverageOf,
  hasPgError,
  requireReader,
} from '../../inventory/inventory-access.js';
import { requireInventoryEnabled } from '../../inventory/inventory-scope.js';
import { customerAccessOf } from '../customer-scope.js';
import { permissionsOf } from '../customer.service.js';
import { billingWriteAccessOf, cancelOrder, insertOrder } from './customer-billing.repository.js';
import { decodeBillingCursor, listOrders, readOrder } from './customer-billing-read.repository.js';

type Actor = { tenantId: string; userId: string };
const CODES = shared.CUSTOMER_ORDER_ERROR_CODES;
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
const withContext = (context?: AuditContext) => (context === undefined ? {} : { context });

type RefusalCode =
  | 'BRANCH_UNAVAILABLE'
  | 'SERVICE_UNAVAILABLE'
  | 'ORDER_CUSTOMER_MISMATCH'
  | 'ORDER_NOT_EDITABLE'
  | 'PACKAGE_UNAVAILABLE'
  | 'PACKAGE_ALREADY_SOLD'
  | 'PRODUCT_UNAVAILABLE'
  | 'ORDER_WAREHOUSE_REQUIRED'
  | 'ORDER_WAREHOUSE_UNAVAILABLE'
  | 'ORDER_TOO_MANY_LOTS';

function refusal(code: RefusalCode): AppException {
  if (
    code === 'ORDER_WAREHOUSE_REQUIRED' ||
    code === 'ORDER_WAREHOUSE_UNAVAILABLE' ||
    code === 'ORDER_TOO_MANY_LOTS'
  )
    return new AppException(422, CODES[code]);
  if (code === 'BRANCH_UNAVAILABLE') return new AppException(422, CODES.BRANCH_UNAVAILABLE);
  if (code === 'SERVICE_UNAVAILABLE') return new AppException(422, CODES.ORDER_SERVICE_UNAVAILABLE);
  if (code === 'ORDER_CUSTOMER_MISMATCH')
    return new AppException(422, CODES.ORDER_CUSTOMER_MISMATCH);
  if (code === 'PACKAGE_UNAVAILABLE') return new AppException(422, CODES.ORDER_PACKAGE_UNAVAILABLE);
  if (code === 'PACKAGE_ALREADY_SOLD')
    return new AppException(409, CODES.ORDER_PACKAGE_ALREADY_SOLD);
  if (code === 'PRODUCT_UNAVAILABLE') return new AppException(422, CODES.ORDER_PRODUCT_UNAVAILABLE);
  return new AppException(409, CODES.ORDER_NOT_EDITABLE);
}

function present(order: shared.CustomerOrder): shared.CustomerOrder {
  return {
    ...order,
    cancelReason: order.cancelReason === null ? null : shared.maskPhonesInText(order.cancelReason),
    items: order.items.map((item) => ({
      ...item,
      packageTitle: item.packageTitle === null ? null : shared.maskPhonesInText(item.packageTitle),
      productName: item.productName === null ? null : shared.maskPhonesInText(item.productName),
    })),
  };
}

@Injectable()
export class CustomerOrderService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  async create(
    actor: Actor,
    customerId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerOrder> {
    return withTenant(actor.tenantId, (tx) =>
      this.createInTx(tx, actor, customerId, rawBody, context),
    ).catch((error: unknown) => {
      // A concurrent sale that the advisory lock did not order: the balance CHECK refuses it.
      if (hasPgError(error, '23514', (e) => e.constraint === 'stock_balances_quantity_nonneg'))
        throw new AppException(409, shared.INVENTORY_ERROR_CODES.INSUFFICIENT_STOCK);
      throw error;
    });
  }

  /** S20-03b: the whole create inside the caller's transaction; every failure throws. */
  async createInTx(
    tx: Tx,
    actor: Actor,
    customerId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerOrder> {
    const effective = await permissionsOf(tx, actor.userId);
    const access = billingWriteAccessOf(effective, actor.userId, 'customer.order');
    const parsed = shared.createCustomerOrderBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const { branchId, items, warehouseId } = parsed.data;
    let productCoverage: Coverage | undefined;
    if (items.some((item) => item.kind === 'product')) {
      requireReader(effective);
      await requireInventoryEnabled(tx);
      productCoverage = coverageOf(effective, ['inventory.view', 'inventory.manage']);
    }
    const result = await insertOrder(tx, access, {
      customerId,
      branchId,
      items,
      ...(warehouseId === undefined ? {} : { warehouseId }),
      ...(productCoverage === undefined ? {} : { productCoverage }),
    });
    if (!result.ok) {
      if (result.code === 'ORDER_INSUFFICIENT_STOCK')
        throw new AppException(
          422,
          CODES.ORDER_INSUFFICIENT_STOCK,
          undefined,
          {},
          { shortages: result.shortages },
        );
      throw refusal(result.code);
    }
    const posted =
      result.stockDocumentId !== null && result.warehouseId !== null
        ? { documentId: result.stockDocumentId, warehouseId: result.warehouseId }
        : null;
    await this.audit.record(tx, {
      action: 'customer.order_created',
      actor: { kind: 'user', id: actor.userId },
      objectId: result.orderId,
      after: {
        customerId: result.customerId,
        branchId,
        itemCount: items.length,
        totalVnd: result.totalVnd,
        ...(posted === null
          ? {}
          : { stockDocumentId: posted.documentId, warehouseId: posted.warehouseId }),
      },
      ...withContext(context),
    });
    if (posted !== null)
      await this.audit.record(tx, {
        action: 'inventory.document_posted',
        actor: { kind: 'user', id: actor.userId },
        objectId: posted.documentId,
        after: {
          documentId: posted.documentId,
          kind: 'sale_issue',
          source: 'manual',
          lineCount: result.lineCount,
          warehouseIds: [posted.warehouseId],
          customerOrderId: result.orderId,
        },
        ...withContext(context),
      });
    return shared.customerOrderSchema.parse(present(await readOrder(tx, result.orderId)));
  }

  async cancel(
    actor: Actor,
    customerId: string,
    orderId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerOrder> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const access = billingWriteAccessOf(effective, actor.userId, 'customer.order');
      const parsed = shared.cancelCustomerOrderBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      const result = await cancelOrder(tx, access, {
        customerId,
        orderId,
        reason: parsed.data.reason,
      });
      if (!result.ok) throw refusal(result.code);
      const id = orderId.toLowerCase();
      await this.audit.record(tx, {
        action: 'customer.order_cancelled',
        actor: { kind: 'user', id: actor.userId },
        objectId: id,
        before: { status: 'active' },
        after: {
          status: 'cancelled',
          customerId: result.customerId,
          itemCount: result.itemCount,
          totalVnd: result.totalVnd,
        },
        ...withContext(context),
      });
      return shared.customerOrderSchema.parse(present(await readOrder(tx, id)));
    });
  }

  async list(
    actor: Actor,
    customerId: string,
    rawQuery: unknown,
  ): Promise<shared.CustomerOrderList> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const access = customerAccessOf(effective, actor.userId);
      const parsed = shared.customerOrderListQuerySchema.safeParse(rawQuery);
      if (!parsed.success) throw badRequest();
      const { cursor, limit } = parsed.data;
      const after = cursor === undefined ? undefined : decodeBillingCursor(cursor);
      if (cursor !== undefined && after === undefined) throw badRequest();
      const page = await listOrders(tx, access, customerId, { after, limit });
      return shared.customerOrderListSchema.parse({
        items: page.items.map(present),
        nextCursor: page.nextCursor,
      });
    });
  }
}
