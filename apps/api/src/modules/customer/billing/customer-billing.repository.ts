// S19-02b: scoped writes for orders, order items and the append-only payment ledger (migration 0106).
// Runs in the caller's withTenant; raw SQL with explicit columns (spa_app column grants deny
// Drizzle insert(), 42501); no UPDATE/DELETE of items or payments. Scope failures throw, business
// refusals return { ok: false, code }.
// S32-05: any new write path that records, reverses or cancels an order's money MUST call
// settleVoucherOrder (voucher-settlement.ts) in the same transaction.
import * as shared from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import {
  foundInScope,
  scopePredicate,
  scopedNotFound,
  verifiedScope,
} from '../../rbac/scope-sql.js';
import { type Coverage, covers } from '../../inventory/inventory-access.js';
import { postReversal, readDocument } from '../../inventory/stock-ledger.repository.js';
import { customerLineage } from '../customer-merge.repository.js';
import {
  CUSTOMER_RESOURCE,
  type CustomerAccess,
  customerAccessOf,
  customerScopeWhere,
  notMerged,
} from '../customer-scope.js';
import {
  lockCustomerBilling,
  readBalanceState,
  readCancelRelease,
  spendBalance,
} from './customer-balance-ledger.repository.js';
import { orderHasOpenConversion } from './package-conversion-order.repository.js';
import { planSale, postSale, type PlanSaleResult } from './sale-issue.repository.js';

const uuid = z.uuid();
const paymentMethodSchema = z.enum(shared.CUSTOMER_PAYMENT_METHODS);

export interface BillingWriteAccess {
  readonly customer: CustomerAccess;
  readonly write: shared.Scope;
}

/** 403 PERMISSION_DENIED without customer.view or the write permission; write scope verified. */
export function billingWriteAccessOf(
  effective: shared.EffectivePermissions,
  userId: string,
  permission: 'customer.order' | 'customer.package' | 'customer.payment' | 'customer.refund',
): BillingWriteAccess {
  const customer = customerAccessOf(effective, userId);
  const write = shared.scopeOf(effective, permission);
  if (write === undefined) throw new AppException(403, PERMISSION_DENIED);
  return { customer, write: verifiedScope(write) };
}

const list = async <T extends Record<string, unknown>>(tx: Tx, q: SQL) =>
  (await tx.execute<T>(q)).rows;

/** Kept customer id in customer.view (one merge hop); malformed/missing/other tenant/out of scope: 404. */
export async function resolveBillingCustomer(
  tx: Tx,
  access: CustomerAccess,
  customerId: string,
): Promise<string> {
  if (!uuid.safeParse(customerId).success) throw scopedNotFound();
  const hop = foundInScope(
    await list<{ id: string; into: string | null }>(
      tx,
      sql`SELECT id, merged_into_id AS "into" FROM customers WHERE id = ${customerId}`,
    ),
  );
  const kept = hop.into ?? hop.id;
  const main = foundInScope(
    await list<{ id: string }>(
      tx,
      sql`SELECT customers.id FROM customers WHERE customers.id = ${kept}
        AND ${notMerged} AND ${customerScopeWhere(access)}`,
    ),
  );
  return main.id;
}

/** The customer must be in the write scope for this branch; the branch part only counts when the
 * branch is in the write scope (else dropped, fail closed). `null` (a record with no branch) does
 * not narrow the scope. 404 otherwise. */
export async function requireWritable(
  tx: Tx,
  access: BillingWriteAccess,
  kept: string,
  branchId: string | null,
): Promise<void> {
  const { write } = access;
  const narrowed: shared.Scope =
    write.all || branchId === null
      ? write
      : {
          ...write,
          branchIds: write.branchIds.includes(branchId.toLowerCase()) ? write.branchIds : [],
        };
  const rows = await list<{ id: string }>(
    tx,
    sql`SELECT customers.id FROM customers WHERE customers.id = ${kept}
      AND ${scopePredicate(CUSTOMER_RESOURCE, { userId: access.customer.userId, scope: narrowed })}`,
  );
  if (rows.length === 0) throw scopedNotFound();
}

export async function branchAvailable(tx: Tx, branchId: string): Promise<boolean> {
  if (!uuid.safeParse(branchId).success) return false;
  const rows = await list<{ id: string }>(
    tx,
    sql`SELECT id FROM branches WHERE id = ${branchId} AND status = 'active'`,
  );
  return rows.length > 0;
}

/** S25-03d: the earlier order this user created with the same Idempotency-Key (RLS limits it to the tenant). */
export async function findOrderByIdempotencyKey(
  tx: Tx,
  userId: string,
  key: string,
): Promise<{ id: string; requestHash: string; branchId: string } | undefined> {
  const rows = await list<{ id: string; requestHash: string; branchId: string }>(
    tx,
    sql`SELECT id::text AS id, request_hash AS "requestHash", branch_id::text AS "branchId"
      FROM customer_orders WHERE created_by = ${userId}::uuid AND idempotency_key = ${key} LIMIT 1`,
  );
  return rows[0];
}

export type InsertOrderResult =
  | {
      ok: true;
      orderId: string;
      customerId: string;
      totalVnd: number;
      stockDocumentId: string | null;
      warehouseId: string | null;
      lineCount: number;
    }
  | {
      ok: false;
      code:
        | 'BRANCH_UNAVAILABLE'
        | 'SERVICE_UNAVAILABLE'
        | 'ORDER_CUSTOMER_MISMATCH'
        | 'PACKAGE_UNAVAILABLE'
        | 'PACKAGE_ALREADY_SOLD'
        | 'PRODUCT_UNAVAILABLE'
        | 'VOUCHER_UNAVAILABLE'
        | 'VOUCHER_PRICE_CHANGED'
        | 'ORDER_VOUCHER_MIXED'
        | 'ORDER_WAREHOUSE_REQUIRED'
        | 'ORDER_WAREHOUSE_UNAVAILABLE'
        | 'ORDER_TOO_MANY_LOTS';
    }
  | Extract<PlanSaleResult, { code: 'ORDER_INSUFFICIENT_STOCK' }>;

export async function insertOrder(
  tx: Tx,
  access: BillingWriteAccess,
  input: {
    customerId: string;
    branchId: string;
    items: unknown;
    warehouseId?: string;
    productCoverage?: Coverage;
    idempotency?: { key: string; requestHash: string };
  },
): Promise<InsertOrderResult> {
  const items: shared.OrderItemInput[] = shared.orderItemsSchema.parse(input.items);
  const kept = await resolveBillingCustomer(tx, access.customer, input.customerId);
  await requireWritable(tx, access, kept, input.branchId);
  const productLines = items.filter(
    (item): item is Extract<shared.OrderItemInput, { kind: 'product' }> => item.kind === 'product',
  );
  if (
    productLines.length > 0 &&
    (input.productCoverage === undefined || !covers(input.productCoverage, input.branchId))
  )
    throw scopedNotFound();
  // S32-05 (V13): a voucher is sold on an order of its own. After every 404, before any write.
  if (
    items.some((item) => item.kind === 'voucher') &&
    items.some((item) => item.kind !== 'voucher')
  )
    return { ok: false, code: 'ORDER_VOUCHER_MIXED' };
  if (!(await branchAvailable(tx, input.branchId)))
    return { ok: false, code: 'BRANCH_UNAVAILABLE' };
  const packageLines = items.filter(
    (item): item is Extract<shared.OrderItemInput, { kind: 'package' }> => item.kind === 'package',
  );
  const packageIds = packageLines.map((line) => line.customerPackageId);
  if (packageIds.length > 0) {
    if (new Set(packageIds).size !== packageIds.length)
      return { ok: false, code: 'PACKAGE_ALREADY_SOLD' };
    const owned = await list<{ id: string; status: string; branchId: string | null }>(
      tx,
      sql`SELECT id, status, branch_id AS "branchId" FROM customer_packages WHERE id = ANY (${sql.param(packageIds)}::uuid[])
        AND customer_id = ANY (${customerLineage(sql`${kept}::uuid`)}) ORDER BY id FOR UPDATE`,
    );
    if (owned.length !== packageIds.length) return { ok: false, code: 'ORDER_CUSTOMER_MISMATCH' };
    for (const packageBranchId of new Set(owned.map((row) => row.branchId)))
      await requireWritable(tx, access, kept, packageBranchId);
    if (owned.some((row) => row.status === 'cancelled' || row.status === 'expired'))
      return { ok: false, code: 'PACKAGE_UNAVAILABLE' };
    const sold = await list<{ id: string }>(
      tx,
      sql`SELECT i.id FROM customer_order_items i
        JOIN customer_orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
        WHERE i.customer_package_id = ANY (${sql.param(packageIds)}::uuid[]) AND o.status = 'active'
        LIMIT 1`,
    );
    if (sold.length > 0) return { ok: false, code: 'PACKAGE_ALREADY_SOLD' };
  }
  const serviceLines = items.filter(
    (item): item is Extract<shared.OrderItemInput, { kind: 'service' }> => item.kind === 'service',
  );
  const serviceIds = [...new Set(serviceLines.map((line) => line.serviceId))];
  if (serviceIds.length > 0) {
    const active = await list<{ id: string }>(
      tx,
      sql`SELECT id FROM services WHERE id = ANY (${sql.param(serviceIds)}::uuid[])
        AND status = 'active' ORDER BY id FOR SHARE`,
    );
    if (active.length !== serviceIds.length) return { ok: false, code: 'SERVICE_UNAVAILABLE' };
  }
  const voucherLines = items.filter(
    (item): item is Extract<shared.OrderItemInput, { kind: 'voucher' }> => item.kind === 'voucher',
  );
  // S32-04: the locked catalogue row is the only source of the snapshot copied into the line.
  const voucherRows = new Map<
    string,
    { name: string; faceValueVnd: number; salePriceVnd: number; validDays: number | null }
  >();
  const voucherIds = [...new Set(voucherLines.map((line) => line.voucherId))];
  if (voucherIds.length > 0) {
    const locked = await list<{
      id: string;
      name: string;
      faceValueVnd: string;
      salePriceVnd: string;
      validDays: number | null;
    }>(
      tx,
      sql`SELECT id::text AS id, name, face_value_vnd::text AS "faceValueVnd",
        sale_price_vnd::text AS "salePriceVnd", valid_days AS "validDays"
        FROM vouchers WHERE id = ANY (${sql.param(voucherIds)}::uuid[]) AND status = 'active'
        ORDER BY id FOR SHARE`,
    );
    if (locked.length !== voucherIds.length) return { ok: false, code: 'VOUCHER_UNAVAILABLE' };
    for (const row of locked)
      voucherRows.set(row.id.toLowerCase(), {
        name: row.name,
        faceValueVnd: Number(row.faceValueVnd),
        salePriceVnd: Number(row.salePriceVnd),
        validDays: row.validDays,
      });
    if (
      voucherLines.some(
        (line) => voucherRows.get(line.voucherId.toLowerCase())!.salePriceVnd !== line.unitPriceVnd,
      )
    )
      return { ok: false, code: 'VOUCHER_PRICE_CHANGED' };
  }
  const productIds = productLines.map((line) => line.productId);
  let plan: Extract<PlanSaleResult, { ok: true }> | null = null;
  if (productIds.length > 0) {
    const sellable = await list<{ id: string; baseUnit: string }>(
      tx,
      sql`SELECT id::text AS id, base_unit AS "baseUnit" FROM products WHERE id = ANY (${sql.param(productIds)}::uuid[])
        AND kind = 'retail' AND status = 'active' ORDER BY id FOR SHARE`,
    );
    if (sellable.length !== productIds.length) return { ok: false, code: 'PRODUCT_UNAVAILABLE' };
    const baseUnitOf = new Map(sellable.map((row) => [row.id, row.baseUnit]));
    const planned = await planSale(tx, {
      branchId: input.branchId,
      ...(input.warehouseId === undefined ? {} : { warehouseId: input.warehouseId }),
      lines: productLines.map((line) => ({
        productId: line.productId,
        quantity: line.quantity,
        baseUnit: baseUnitOf.get(line.productId.toLowerCase())!,
      })),
      coverage: input.productCoverage!,
    });
    if (!planned.ok) return planned;
    plan = planned;
  }
  const orderId = uuidv7();
  await tx.execute(sql`INSERT INTO customer_orders
    (id, tenant_id, customer_id, branch_id, created_by, idempotency_key, request_hash)
    VALUES (${orderId}, current_setting('app.tenant_id')::uuid, ${kept}, ${input.branchId},
      ${access.customer.userId}, ${input.idempotency?.key ?? null},
      ${input.idempotency?.requestHash ?? null})`);
  for (const line of serviceLines) {
    const itemId = uuidv7();
    await tx.execute(sql`INSERT INTO customer_order_items
      (id, tenant_id, order_id, kind, service_id, unit_price_vnd)
      VALUES (${itemId}, current_setting('app.tenant_id')::uuid, ${orderId}, 'service',
        ${line.serviceId}, ${line.unitPriceVnd})`);
  }
  for (const line of packageLines) {
    const itemId = uuidv7();
    await tx.execute(sql`INSERT INTO customer_order_items
      (id, tenant_id, order_id, kind, customer_package_id, unit_price_vnd)
      VALUES (${itemId}, current_setting('app.tenant_id')::uuid, ${orderId}, 'package',
        ${line.customerPackageId}, ${line.unitPriceVnd})`);
  }
  for (const line of voucherLines) {
    const itemId = uuidv7();
    const snapshot = voucherRows.get(line.voucherId.toLowerCase())!;
    await tx.execute(sql`INSERT INTO customer_order_items
      (id, tenant_id, order_id, kind, voucher_id, voucher_name, face_value_vnd, valid_days,
        unit_price_vnd)
      VALUES (${itemId}, current_setting('app.tenant_id')::uuid, ${orderId}, 'voucher',
        ${line.voucherId}, ${snapshot.name}, ${snapshot.faceValueVnd}, ${snapshot.validDays},
        ${snapshot.salePriceVnd})`);
  }
  for (const line of productLines) {
    const itemId = uuidv7();
    const cost =
      plan?.lines.find(
        (planned) => planned.productId.toLowerCase() === line.productId.toLowerCase(),
      )?.costVnd ?? null;
    await tx.execute(sql`INSERT INTO customer_order_items
      (id, tenant_id, order_id, kind, product_id, quantity, unit_price_vnd, cost_total_vnd)
      VALUES (${itemId}, current_setting('app.tenant_id')::uuid, ${orderId}, 'product',
        ${line.productId}, ${line.quantity}, ${line.unitPriceVnd}, ${cost})`);
  }
  const stockDocumentId =
    plan === null
      ? null
      : await postSale(tx, { orderId, actorUserId: access.customer.userId, plan });
  return {
    ok: true,
    orderId,
    customerId: kept,
    totalVnd: shared.orderTotalVnd(items),
    stockDocumentId,
    warehouseId: plan === null ? null : plan.warehouseId,
    lineCount: plan === null ? 0 : plan.ledgerLines.length,
  };
}

export type CancelOrderResult =
  | {
      ok: true;
      version: number;
      itemCount: number;
      totalVnd: number;
      customerId: string;
      saleDocumentId: string | null;
      reversalDocumentId: string | null;
      reversalLineCount: number;
      reversalWarehouseIds: string[];
      release: shared.CancelRelease;
    }
  | { ok: false; code: 'ORDER_NOT_EDITABLE' };

export async function cancelOrder(
  tx: Tx,
  access: BillingWriteAccess,
  input: { customerId: string; orderId: string; reason: string; stockCoverage?: Coverage | null },
): Promise<CancelOrderResult> {
  const reason = shared.billingReasonSchema.parse(input.reason);
  const kept = await resolveBillingCustomer(tx, access.customer, input.customerId);
  await lockCustomerBilling(tx, kept);
  if (!uuid.safeParse(input.orderId).success) throw scopedNotFound();
  const order = foundInScope(
    await list<{ branchId: string; status: string }>(
      tx,
      sql`SELECT branch_id AS "branchId", status FROM customer_orders WHERE id = ${input.orderId}
        AND customer_id = ANY (${customerLineage(sql`${kept}::uuid`)}) FOR UPDATE`,
    ),
  );
  await requireWritable(tx, access, kept, order.branchId);
  if (order.status !== 'active') return { ok: false, code: 'ORDER_NOT_EDITABLE' };
  // Owner's rule (Q-106, 2026-12-24), permanent: an order with a returned line can never be
  // cancelled, or the customer would get back more than they paid. Read after the order row lock.
  const returned = await list<{ found: boolean }>(
    tx,
    sql`SELECT EXISTS (SELECT 1 FROM customer_order_returns r
      JOIN customer_order_items i ON i.tenant_id = r.tenant_id AND i.id = r.order_item_id
      WHERE i.order_id = ${input.orderId}::uuid) AS found`,
  );
  if (returned[0]?.found !== false) return { ok: false, code: 'ORDER_NOT_EDITABLE' };
  // Q-106 (3), the owner's rule, permanent: nor can an order whose package has sessions converted
  // to balance, until every conversion is undone. A conversion holds the same billing lock.
  if (await orderHasOpenConversion(tx, input.orderId))
    return { ok: false, code: 'ORDER_NOT_EDITABLE' };
  // S32-02c: what the cancel gives back is read while the order still counts as active; nothing is
  // written to the ledger (credits count only for active orders).
  const release = await readCancelRelease(tx, kept, input.orderId);
  // S25-03e: an order that sold products reverses its sale_issue document in this transaction;
  // an archived product or warehouse makes postReversal throw 422 and the whole cancel rolls back.
  const sale = await list<{ id: string }>(
    tx,
    sql`SELECT id::text AS id FROM stock_documents
      WHERE kind = 'sale_issue' AND customer_order_id = ${input.orderId}::uuid`,
  );
  let reversalDocumentId: string | null = null;
  let reversalLineCount = 0;
  let reversalWarehouseIds: string[] = [];
  const saleDocumentId = sale[0]?.id ?? null;
  if (saleDocumentId !== null) {
    if (input.stockCoverage === undefined || input.stockCoverage === null)
      throw new AppException(403, PERMISSION_DENIED);
    if (!covers(input.stockCoverage, order.branchId)) throw scopedNotFound();
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id') || ':stock-reversal:' || ${saleDocumentId}, 0))`,
    );
    const original = await readDocument(tx, saleDocumentId);
    if (original === undefined) throw new Error('sale document missing');
    reversalDocumentId = await postReversal(tx, {
      original,
      actorUserId: access.customer.userId,
      reasonCode: 'order_cancelled',
      note: null,
    });
    reversalLineCount = original.lines.length;
    reversalWarehouseIds = [
      ...new Set(original.lines.map((line) => line.warehouseId.toLowerCase())),
    ].sort();
  }
  const updated = foundInScope(
    await list<{ version: number }>(
      tx,
      sql`UPDATE customer_orders SET status = 'cancelled', cancel_reason = ${reason},
        version = version + 1, updated_at = now() WHERE id = ${input.orderId} RETURNING version`,
    ),
  );
  const totals = foundInScope(
    await list<{ itemCount: number; total: string }>(
      tx,
      sql`SELECT count(*)::int AS "itemCount", coalesce(sum(unit_price_vnd * quantity), 0)::text AS total
        FROM customer_order_items WHERE order_id = ${input.orderId}`,
    ),
  );
  return {
    ok: true,
    version: updated.version,
    itemCount: totals.itemCount,
    totalVnd: shared.vndFromText(totals.total),
    customerId: kept,
    saleDocumentId,
    reversalDocumentId,
    reversalLineCount,
    reversalWarehouseIds,
    release,
  };
}

export type RecordPaymentResult =
  | { ok: true; paymentId: string; customerId: string }
  | {
      ok: false;
      code: 'BRANCH_UNAVAILABLE' | 'ORDER_CUSTOMER_MISMATCH' | 'ORDER_NOT_EDITABLE';
    };

export async function recordPayment(
  tx: Tx,
  access: BillingWriteAccess,
  input: {
    customerId: string;
    orderId: string | null;
    branchId: string;
    amountVnd: number;
    method: string;
  },
): Promise<RecordPaymentResult> {
  const amountVnd = shared.paymentAmountSchema.parse(input.amountVnd);
  const method = paymentMethodSchema.parse(input.method);
  const kept = await resolveBillingCustomer(tx, access.customer, input.customerId);
  await requireWritable(tx, access, kept, input.branchId);
  if (!(await branchAvailable(tx, input.branchId)))
    return { ok: false, code: 'BRANCH_UNAVAILABLE' };
  // Lock order: billing lock, then the order row lock (S32-05 grants inside this transaction).
  await lockCustomerBilling(tx, kept);
  let storedCustomerId = kept;
  if (input.orderId !== null) {
    if (!uuid.safeParse(input.orderId).success)
      return { ok: false, code: 'ORDER_CUSTOMER_MISMATCH' };
    const order = await list<{ customerId: string; status: string }>(
      tx,
      sql`SELECT customer_id AS "customerId", status FROM customer_orders WHERE id = ${input.orderId}
        AND customer_id = ANY (${customerLineage(sql`${kept}::uuid`)}) FOR SHARE`,
    );
    if (order.length === 0) return { ok: false, code: 'ORDER_CUSTOMER_MISMATCH' };
    if (order[0]!.status !== 'active') return { ok: false, code: 'ORDER_NOT_EDITABLE' };
    storedCustomerId = order[0]!.customerId;
  }
  const paymentId = uuidv7();
  await tx.execute(sql`INSERT INTO customer_payments
    (id, tenant_id, customer_id, order_id, branch_id, amount_vnd, method, kind, actor_user_id)
    VALUES (${paymentId}, current_setting('app.tenant_id')::uuid, ${storedCustomerId},
      ${input.orderId}::uuid, ${input.branchId}, ${amountVnd}, ${method}, 'payment',
      ${access.customer.userId})`);
  return { ok: true, paymentId, customerId: storedCustomerId };
}

/** Unreversed payment ids linked to one order, oldest first (a cancel refund reverses each once). */
export async function unreversedOrderPaymentIds(tx: Tx, orderId: string): Promise<string[]> {
  const rows = await list<{ id: string }>(
    tx,
    sql`SELECT p.id::text AS id
      FROM customer_payments p
      WHERE p.order_id = ${orderId.toLowerCase()}::uuid
        AND p.kind = 'payment'
        AND NOT EXISTS (SELECT 1 FROM customer_payments r
          WHERE r.tenant_id = p.tenant_id AND r.reverses_payment_id = p.id)
      ORDER BY p.created_at, p.id`,
  );
  return rows.map((row) => row.id);
}

export type ApplyCreditResult =
  | {
      ok: true;
      paymentId: string;
      paymentIds: string[];
      allocations: { grantId: string | null; amountVnd: number }[];
      customerId: string;
    }
  | {
      ok: false;
      code:
        | 'BRANCH_UNAVAILABLE'
        | 'ORDER_CUSTOMER_MISMATCH'
        | 'ORDER_NOT_EDITABLE'
        | 'CREDIT_INSUFFICIENT'
        | 'CREDIT_EXCEEDS_REMAINING';
    };

/** Applies existing unallocated credit to one active order (no cash collected, no revenue). */
export async function applyCredit(
  tx: Tx,
  access: BillingWriteAccess,
  input: {
    customerId: string;
    orderId: string;
    branchId: string;
    amountVnd: number;
  },
): Promise<ApplyCreditResult> {
  const amountVnd = shared.paymentAmountSchema.parse(input.amountVnd);
  const kept = await resolveBillingCustomer(tx, access.customer, input.customerId);
  await requireWritable(tx, access, kept, input.branchId);
  if (!(await branchAvailable(tx, input.branchId)))
    return { ok: false, code: 'BRANCH_UNAVAILABLE' };
  if (!uuid.safeParse(input.orderId).success) return { ok: false, code: 'ORDER_CUSTOMER_MISMATCH' };
  const orderId = input.orderId.toLowerCase();
  await lockCustomerBilling(tx, kept);
  const order = await list<{ customerId: string; branchId: string; status: string }>(
    tx,
    sql`SELECT customer_id AS "customerId", branch_id AS "branchId", status
      FROM customer_orders WHERE id = ${orderId}
        AND customer_id = ANY (${customerLineage(sql`${kept}::uuid`)}) FOR SHARE`,
  );
  if (order.length === 0) return { ok: false, code: 'ORDER_CUSTOMER_MISMATCH' };
  await requireWritable(tx, access, kept, order[0]!.branchId);
  if (order[0]!.status !== 'active') return { ok: false, code: 'ORDER_NOT_EDITABLE' };
  const spent = await spendBalance(tx, {
    kept,
    orderId,
    orderCustomerId: order[0]!.customerId,
    branchId: input.branchId,
    amountVnd,
    actorUserId: access.customer.userId,
  });
  if (!spent.ok) return { ok: false, code: spent.code };
  return {
    ok: true,
    paymentId: spent.rows[0]!.id,
    paymentIds: spent.rows.map((row) => row.id),
    allocations: spent.rows.map((row) => ({ grantId: row.grantId, amountVnd: row.amountVnd })),
    customerId: order[0]!.customerId,
  };
}

export type ReversePaymentResult =
  | {
      ok: true;
      reversalId: string;
      customerId: string;
      branchId: string;
      amountVnd: number;
      method: shared.CustomerPaymentMethod;
      orderId: string | null;
    }
  | {
      ok: false;
      code: 'PAYMENT_ALREADY_REVERSED' | 'PAYMENT_NOT_REVERSIBLE' | 'PAYMENT_CREDIT_IN_USE';
    };

export async function reversePayment(
  tx: Tx,
  access: BillingWriteAccess,
  input: { customerId: string; paymentId: string; reason: string },
): Promise<ReversePaymentResult> {
  const reason = shared.billingReasonSchema.parse(input.reason);
  const kept = await resolveBillingCustomer(tx, access.customer, input.customerId);
  await lockCustomerBilling(tx, kept);
  if (!uuid.safeParse(input.paymentId).success) throw scopedNotFound();
  const original = foundInScope(
    await list<{
      kind: shared.CustomerPaymentKind;
      branchId: string;
      reversed: boolean;
      amountVnd: string;
      orderId: string | null;
    }>(
      tx,
      sql`SELECT p.kind, p.branch_id AS "branchId", p.amount_vnd::text AS "amountVnd",
          p.order_id::text AS "orderId",
          EXISTS (SELECT 1 FROM customer_payments r
            WHERE r.tenant_id = p.tenant_id AND r.reverses_payment_id = p.id) AS reversed
        FROM customer_payments p WHERE p.id = ${input.paymentId}
          AND p.customer_id = ANY (${customerLineage(sql`${kept}::uuid`)})`,
    ),
  );
  await requireWritable(tx, access, kept, original.branchId);
  const refusal = shared.reversalRefusal(original.kind, original.reversed);
  if (refusal !== null) return { ok: false, code: refusal };
  // Q-107: an order with a returned line, or with package sessions converted to balance and not
  // undone, must stay fully paid. The customer already got balance for that money, so a reversal may
  // only take back what was collected on top (a mistyped payment). A return holds the same billing
  // lock, so the two run one after the other.
  let mustStayPaid = false;
  if (original.orderId !== null) {
    // The order row lock comes after the billing lock, as everywhere. A merge that commits between
    // two requests gives them different kept customers, so different billing locks: this row is then
    // what makes a reversal and a conversion or return of the same order wait for each other.
    await tx.execute(
      sql`SELECT id FROM customer_orders WHERE id = ${original.orderId}::uuid FOR UPDATE`,
    );
    const returned = await list<{ found: boolean }>(
      tx,
      sql`SELECT EXISTS (SELECT 1 FROM customer_order_returns r
        JOIN customer_order_items i ON i.tenant_id = r.tenant_id AND i.id = r.order_item_id
        WHERE i.order_id = ${original.orderId}::uuid) AS found`,
    );
    mustStayPaid =
      returned[0]?.found !== false || (await orderHasOpenConversion(tx, original.orderId));
  }
  // Read after the order row lock: it must see a reversal that committed while this one waited.
  const state = await readBalanceState(tx, kept);
  const amountVnd = shared.vndFromText(original.amountVnd);
  const orderId = original.orderId?.toLowerCase() ?? null;
  if (mustStayPaid && orderId !== null && shared.reversalUnderpaysOrder(state, orderId, amountVnd))
    return { ok: false, code: 'PAYMENT_NOT_REVERSIBLE' };
  if (shared.reversalStrandsCredit(state, orderId, amountVnd))
    return { ok: false, code: 'PAYMENT_CREDIT_IN_USE' };
  const reversalId = uuidv7();
  const inserted = await list<{
    amount: string;
    method: shared.CustomerPaymentMethod;
    orderId: string | null;
    customerId: string;
    branchId: string;
  }>(
    tx,
    sql`INSERT INTO customer_payments
      (id, tenant_id, customer_id, order_id, branch_id, amount_vnd, method, kind,
        reverses_payment_id, reason, actor_user_id)
      SELECT ${reversalId}::uuid, current_setting('app.tenant_id')::uuid, o.customer_id, o.order_id,
        o.branch_id, o.amount_vnd, o.method, 'reversal', o.id, ${reason}::text,
        ${access.customer.userId}::uuid
      FROM customer_payments o WHERE o.id = ${input.paymentId} AND o.kind = 'payment'
      ON CONFLICT (tenant_id, reverses_payment_id) WHERE reverses_payment_id IS NOT NULL DO NOTHING
      RETURNING amount_vnd::text AS amount, method, order_id AS "orderId",
        customer_id AS "customerId", branch_id AS "branchId"`,
  );
  if (inserted.length === 0) return { ok: false, code: 'PAYMENT_ALREADY_REVERSED' };
  const row = inserted[0]!;
  return {
    ok: true,
    reversalId,
    customerId: row.customerId,
    branchId: row.branchId,
    amountVnd: shared.vndFromText(row.amount),
    method: row.method,
    orderId: row.orderId,
  };
}
