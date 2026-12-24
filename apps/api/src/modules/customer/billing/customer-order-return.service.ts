// S33-03c (V11): one partial return of an order. Restocked goods go back to their own lots, discarded
// goods and services leave the stock alone, and the customer gets one balance grant per valued line.
// The order, the money collected and the revenue never change, and no cash is paid out.
//
// One withTenant transaction, so any failure leaves nothing behind. Permissions (403) come before the
// body (400), scope is 404. Lock order: see order-return.repository.ts. Only a fully paid order can be
// returned (Q-106): otherwise the customer would hold more balance than they paid. Audit holds ids,
// counts and VND only, never the reason. Nothing is logged.
//
// S33-05a: `list` reads the returns of one order with customer.view; it writes and audits nothing.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { type AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import {
  type Coverage,
  coverageOf,
  covers,
  requireReader,
} from '../../inventory/inventory-access.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { customerAccessOf } from '../customer-scope.js';
import { permissionsOf } from '../customer.service.js';
import { postGrant, readBalanceState } from './customer-balance-ledger.repository.js';
import { billingWriteAccessOf } from './customer-billing.repository.js';
import { decodeBillingCursor, listOrderReturns } from './customer-billing-read.repository.js';
import type { PlannedReturnLine } from './order-return-plan.js';
import {
  type OrderReturnRow,
  type PreparedOrderReturn,
  prepareOrderReturn,
  recordOrderReturn,
} from './order-return.repository.js';
import { postSaleReturn, type SaleReturnDocument } from './sale-return.repository.js';

type Actor = { tenantId: string; userId: string };
type Refusal = Extract<Awaited<ReturnType<typeof prepareOrderReturn>>, { ok: false }>['code'];

const CODES = shared.CUSTOMER_ORDER_ERROR_CODES;
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);

function refusal(code: Refusal): AppException {
  switch (code) {
    case 'IDEMPOTENCY_KEY_REUSED':
      return new AppException(409, shared.INVENTORY_ERROR_CODES.IDEMPOTENCY_KEY_REUSED);
    case 'ORDER_NOT_EDITABLE':
    case 'RETURN_QUANTITY_EXCEEDED':
      return new AppException(409, CODES[code]);
    case 'RETURN_ITEM_NOT_FOUND':
    case 'RETURN_ITEM_NOT_RETURNABLE':
    case 'RETURN_HANDLING_INVALID':
      return new AppException(422, CODES[code]);
  }
}

const totalValueOf = (lines: readonly { valueVnd: number }[]) =>
  lines.reduce((total, line) => total + line.valueVnd, 0);

const present = (orderId: string, lines: readonly OrderReturnRow[]): shared.OrderReturn =>
  shared.orderReturnSchema.parse({
    orderId: orderId.toLowerCase(),
    totalValueVnd: totalValueOf(lines),
    lines,
  });

function stockLineOf(line: PlannedReturnLine): { productId: string; quantity: number } {
  if (line.productId === null) throw new Error('restocked line without a product');
  return { productId: line.productId, quantity: line.quantity };
}

@Injectable()
export class CustomerOrderReturnService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  /** `replayed`: this user already made this exact return under the key; nothing is written then. */
  async create(
    actor: Actor,
    customerId: string,
    orderId: string,
    rawBody: unknown,
    key: string | undefined,
    context?: AuditContext,
  ): Promise<{ orderReturn: shared.OrderReturn; replayed: boolean }> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const access = billingWriteAccessOf(effective, actor.userId, 'customer.refund');
      const parsed = shared.createOrderReturnBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      const { reason, lines } = parsed.data;
      // No requireInventoryEnabled: like a cancel, a return must stay possible if the plan lapses.
      let stockCoverage: Coverage | undefined;
      if (lines.some((line) => line.handling === 'restock')) {
        requireReader(effective);
        stockCoverage = coverageOf(effective, ['inventory.view', 'inventory.manage']);
      }
      if (key === undefined || !shared.ORDER_IDEMPOTENCY_KEY_PATTERN.test(key)) throw badRequest();

      const result = await prepareOrderReturn(tx, access, {
        customerId,
        orderId,
        reason,
        idempotencyKey: key,
        lines,
      });
      if (!result.ok) throw refusal(result.code);
      if (result.replayed) return { orderReturn: present(orderId, result.returns), replayed: true };

      const { prepared } = result;
      if (stockCoverage !== undefined && !covers(stockCoverage, prepared.branchId))
        throw scopedNotFound();
      await this.requireFullyPaid(tx, prepared);

      const restocked = prepared.lines.filter((line) => line.handling === 'restock');
      const stock =
        restocked.length === 0
          ? null
          : await postSaleReturn(tx, {
              orderId: prepared.orderId,
              actorUserId: prepared.actorUserId,
              lines: restocked.map(stockLineOf),
            });
      const grantIds = await this.grant(tx, prepared);
      const returns = await recordOrderReturn(tx, prepared, grantIds);
      await this.record(tx, prepared, returns, stock, context);
      return { orderReturn: present(prepared.orderId, returns), replayed: false };
    });
  }

  async list(
    actor: Actor,
    customerId: string,
    orderId: string,
    rawQuery: unknown,
  ): Promise<shared.OrderReturnList> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const access = customerAccessOf(effective, actor.userId);
      const parsed = shared.customerOrderListQuerySchema.safeParse(rawQuery);
      if (!parsed.success) throw badRequest();
      const { cursor, limit } = parsed.data;
      const after = cursor === undefined ? undefined : decodeBillingCursor(cursor);
      if (cursor !== undefined && after === undefined) throw badRequest();
      const page = await listOrderReturns(tx, access, customerId, orderId, { after, limit });
      return shared.orderReturnListSchema.parse({
        ...page,
        items: page.items.map((item) => ({
          ...item,
          reason: shared.maskPhonesInText(item.reason),
        })),
      });
    });
  }

  /** The billing lock and the order row lock are held, so no payment or reversal can slip in. */
  private async requireFullyPaid(tx: Tx, prepared: PreparedOrderReturn): Promise<void> {
    const state = await readBalanceState(tx, prepared.kept);
    const order = state.orders.find((o) => o.id === prepared.orderId);
    if (order === undefined) throw new Error('returned order missing from the balance state');
    if (shared.orderRemainingVnd(state, order) > 0)
      throw new AppException(409, CODES.ORDER_RETURN_UNPAID);
  }

  /** One grant per line worth more than 0, in line order; the map is keyed by `lineNo`. */
  private async grant(tx: Tx, prepared: PreparedOrderReturn): Promise<Map<number, string>> {
    const grantIds = new Map<number, string>();
    for (const line of prepared.lines) {
      if (line.valueVnd === 0) continue;
      const result = await postGrant(tx, {
        kept: prepared.kept,
        branchId: prepared.branchId,
        amountVnd: line.valueVnd,
        source: line.grantSource,
        reason: prepared.reason,
        expiresOn: null,
        orderItemId: null,
        actorUserId: prepared.actorUserId,
      });
      if (!result.ok) throw new Error(`return grant refused: ${result.code}`);
      grantIds.set(line.lineNo, result.grantId);
    }
    return grantIds;
  }

  private async record(
    tx: Tx,
    prepared: PreparedOrderReturn,
    returns: readonly OrderReturnRow[],
    stock: SaleReturnDocument | null,
    context: AuditContext | undefined,
  ): Promise<void> {
    const actor = { kind: 'user' as const, id: prepared.actorUserId };
    const withContext = context === undefined ? {} : { context };
    await this.audit.record(tx, {
      action: 'customer.order_returned',
      actor,
      objectId: prepared.orderId,
      after: {
        customerId: prepared.kept,
        branchId: prepared.branchId,
        totalValueVnd: totalValueOf(returns),
        ...(stock === null ? {} : { stockDocumentId: stock.documentId }),
        lines: returns.map(({ orderItemId, quantity, valueVnd, handling, grantId }) => ({
          orderItemId,
          quantity,
          valueVnd,
          handling,
          grantId,
        })),
      },
      ...withContext,
    });
    const sourceOf = new Map(prepared.lines.map((line) => [line.lineNo, line.grantSource]));
    for (const line of returns) {
      if (line.grantId === null) continue;
      await this.audit.record(tx, {
        action: 'customer.balance_granted',
        actor,
        objectId: line.grantId,
        after: {
          customerId: prepared.kept,
          branchId: prepared.branchId,
          amountVnd: line.valueVnd,
          source: sourceOf.get(line.lineNo)!,
          expiresOn: null,
        },
        ...withContext,
      });
    }
    if (stock === null) return;
    await this.audit.record(tx, {
      action: 'inventory.document_posted',
      actor,
      objectId: stock.documentId,
      after: {
        documentId: stock.documentId,
        kind: 'sale_return',
        source: 'manual',
        lineCount: stock.lineCount,
        warehouseIds: [stock.warehouseId],
        customerOrderId: prepared.orderId,
      },
      ...withContext,
    });
  }
}
