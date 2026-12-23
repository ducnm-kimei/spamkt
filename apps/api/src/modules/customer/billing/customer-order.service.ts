// S19-03a: create/cancel/list customer orders over the S19-02 repositories. One withTenant per
// call, permissions (403) before body validation (400); scoped repo refusals map to 422/409;
// audit in the same transaction with ids, counts and VND totals only (never a reason); every
// returned cancel reason is masked (stored raw). Nothing logged.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { type AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import {
  type Coverage,
  coverageOf,
  covers,
  hasPgError,
  requireReader,
} from '../../inventory/inventory-access.js';
import { requireInventoryEnabled } from '../../inventory/inventory-scope.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { customerAccessOf } from '../customer-scope.js';
import { permissionsOf } from '../customer.service.js';
import {
  billingWriteAccessOf,
  cancelOrder,
  findOrderByIdempotencyKey,
  insertOrder,
  requireWritable,
  resolveBillingCustomer,
  unreversedOrderPaymentIds,
} from './customer-billing.repository.js';
import { reversePaymentWithAudit } from './customer-payment.service.js';
import { decodeBillingCursor, listOrders, readOrder } from './customer-billing-read.repository.js';
import { orderRequestHash } from './order-request-hash.js';
import { settleVoucherOrder } from './voucher-settlement.js';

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
  | 'VOUCHER_UNAVAILABLE'
  | 'VOUCHER_PRICE_CHANGED'
  | 'ORDER_VOUCHER_MIXED'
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
  if (code === 'VOUCHER_UNAVAILABLE') return new AppException(422, CODES.ORDER_VOUCHER_UNAVAILABLE);
  if (code === 'VOUCHER_PRICE_CHANGED')
    return new AppException(409, CODES.ORDER_VOUCHER_PRICE_CHANGED);
  if (code === 'ORDER_VOUCHER_MIXED') return new AppException(422, CODES.ORDER_VOUCHER_MIXED);
  return new AppException(409, CODES.ORDER_NOT_EDITABLE);
}

export function present(order: shared.CustomerOrder): shared.CustomerOrder {
  return {
    ...order,
    cancelReason: order.cancelReason === null ? null : shared.maskPhonesInText(order.cancelReason),
    items: order.items.map((item) => ({
      ...item,
      packageTitle: item.packageTitle === null ? null : shared.maskPhonesInText(item.packageTitle),
      productName: item.productName === null ? null : shared.maskPhonesInText(item.productName),
      voucherName: item.voucherName === null ? null : shared.maskPhonesInText(item.voucherName),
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
    return (await this.createKeyed(actor, customerId, rawBody, undefined, context)).order;
  }

  /** S25-03d: create with an optional Idempotency-Key (per user); `replayed` when the key already
   * made this exact order (nothing is written then). */
  async createKeyed(
    actor: Actor,
    customerId: string,
    rawBody: unknown,
    key: string | undefined,
    context?: AuditContext,
  ): Promise<{ order: shared.CustomerOrder; replayed: boolean }> {
    return withTenant(actor.tenantId, (tx) =>
      this.createKeyedInTx(tx, actor, customerId, rawBody, context, key),
    ).catch((error: unknown) => {
      // A concurrent sale that the advisory lock did not order: the balance CHECK refuses it.
      if (hasPgError(error, '23514', (e) => e.constraint === 'stock_balances_quantity_nonneg'))
        throw new AppException(409, shared.INVENTORY_ERROR_CODES.INSUFFICIENT_STOCK);
      if (hasPgError(error, '23505', (e) => e.constraint === 'customer_orders_idempotency_key'))
        throw new AppException(409, shared.INVENTORY_ERROR_CODES.IDEMPOTENCY_KEY_REUSED);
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
    return (await this.createKeyedInTx(tx, actor, customerId, rawBody, context, undefined)).order;
  }

  private async createKeyedInTx(
    tx: Tx,
    actor: Actor,
    customerId: string,
    rawBody: unknown,
    context: AuditContext | undefined,
    key: string | undefined,
  ): Promise<{ order: shared.CustomerOrder; replayed: boolean }> {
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
    // After the inventory permission gate: no reader → 403 before a bad key gives 400.
    if (key !== undefined && !shared.ORDER_IDEMPOTENCY_KEY_PATTERN.test(key)) throw badRequest();
    let idempotency: { key: string; requestHash: string } | undefined;
    if (key !== undefined) {
      const requestHash = orderRequestHash(actor.userId, customerId, parsed.data);
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id') || ':order-create:' || ${actor.userId}::text || ':' || ${key}::text, 0))`,
      );
      const prior = await findOrderByIdempotencyKey(tx, actor.userId, key);
      if (prior !== undefined) {
        if (prior.requestHash !== requestHash)
          throw new AppException(409, shared.INVENTORY_ERROR_CODES.IDEMPOTENCY_KEY_REUSED);
        // Same request again: the caller must still see the customer and the branch, else 404.
        const kept = await resolveBillingCustomer(tx, access.customer, customerId);
        await requireWritable(tx, access, kept, prior.branchId);
        if (productCoverage !== undefined && !covers(productCoverage, prior.branchId))
          throw scopedNotFound();
        return {
          order: shared.customerOrderSchema.parse(present(await readOrder(tx, prior.id))),
          replayed: true,
        };
      }
      idempotency = { key, requestHash };
    }
    const result = await insertOrder(tx, access, {
      customerId,
      branchId,
      items,
      ...(warehouseId === undefined ? {} : { warehouseId }),
      ...(productCoverage === undefined ? {} : { productCoverage }),
      ...(idempotency === undefined ? {} : { idempotency }),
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
    return {
      order: shared.customerOrderSchema.parse(present(await readOrder(tx, result.orderId))),
      replayed: false,
    };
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
      // Permissions win over body validation: reversePayments true checks customer.payment before
      // the rest of the body is parsed.
      const wantsReverse =
        typeof rawBody === 'object' &&
        rawBody !== null &&
        (rawBody as { reversePayments?: unknown }).reversePayments === true;
      const paymentAccess = wantsReverse
        ? billingWriteAccessOf(effective, actor.userId, 'customer.payment')
        : null;
      const parsed = shared.cancelCustomerOrderBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      // No requireInventoryEnabled: a cancel must stay possible if the plan lapses.
      const readable =
        shared.scopeOf(effective, 'inventory.view') !== undefined ||
        shared.scopeOf(effective, 'inventory.manage') !== undefined;
      const stockCoverage = readable
        ? coverageOf(effective, ['inventory.view', 'inventory.manage'])
        : null;
      const result = await cancelOrder(tx, access, {
        customerId,
        orderId,
        reason: parsed.data.reason,
        stockCoverage,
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
          ...(result.reversalDocumentId === null
            ? {}
            : { reversalDocumentId: result.reversalDocumentId }),
          ...(result.release.cashCreditReleasedVnd > 0
            ? { creditReleasedVnd: result.release.cashCreditReleasedVnd }
            : {}),
          ...(result.release.grantReturnedVnd > 0
            ? { grantReturnedVnd: result.release.grantReturnedVnd }
            : {}),
          ...(result.release.grantLostVnd > 0 ? { grantLostVnd: result.release.grantLostVnd } : {}),
        },
        ...withContext(context),
      });
      // S32-05: closes the voucher grants (409 and full rollback when one was spent), before any
      // refund so it applies with and without reversePayments.
      await settleVoucherOrder(
        tx,
        this.audit,
        actor.userId,
        { orderId: id, cause: { kind: 'cancel' } },
        context,
      );
      if (result.reversalDocumentId !== null && result.saleDocumentId !== null) {
        await this.audit.record(tx, {
          action: 'inventory.document_posted',
          actor: { kind: 'user', id: actor.userId },
          objectId: result.reversalDocumentId,
          after: {
            documentId: result.reversalDocumentId,
            kind: 'reversal',
            source: 'manual',
            lineCount: result.reversalLineCount,
            warehouseIds: result.reversalWarehouseIds,
            customerOrderId: id,
          },
          ...withContext(context),
        });
        await this.audit.record(tx, {
          action: 'inventory.document_reversed',
          actor: { kind: 'user', id: actor.userId },
          objectId: result.saleDocumentId,
          after: { documentId: result.saleDocumentId, reversalId: result.reversalDocumentId },
          ...withContext(context),
        });
      }
      if (paymentAccess !== null) {
        const paymentIds = await unreversedOrderPaymentIds(tx, id);
        for (const paymentId of paymentIds) {
          const reversed = await reversePaymentWithAudit(
            tx,
            this.audit,
            actor,
            paymentAccess,
            { customerId: result.customerId, paymentId, reason: parsed.data.reason },
            context,
          );
          // A concurrent manual reversal of the same payment is already the wanted end state.
          if (!reversed.ok && reversed.code !== 'PAYMENT_ALREADY_REVERSED') {
            throw new AppException(409, shared.CUSTOMER_PAYMENT_ERROR_CODES[reversed.code]);
          }
        }
      }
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
