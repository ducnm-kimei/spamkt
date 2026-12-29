// S19-02c: scoped reads over the customer billing ledger (orders, payments, balance).
// Runs in the caller's withTenant; RLS applies and every table is tenant-pinned. No customer name
// or phone is selected: only branch, staff and service names. Lineage rows keep their original
// customer_id and are read through customerLineage.
import {
  type BillingSummary,
  type BranchOrder,
  type BranchOrderList,
  type CustomerOrder,
  type CustomerOrderItem,
  type CustomerOrderList,
  type CustomerOrderStatus,
  type CustomerPayment,
  type CustomerPaymentKind,
  type CustomerPaymentRecordMethod,
  type CustomerReturnHandling,
  type OrderReturnEntry,
  type OrderReturnList,
  DISPLAY_TIME_ZONE,
  balanceSummary,
  billingBalanceView,
  customerListName,
  maskPhonesInText,
  debtFromTotals,
  vndFromText,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { foundInScope, scopedNotFound } from '../../rbac/scope-sql.js';
import { customerLineage } from '../customer-merge.repository.js';
import { type CustomerAccess, customerScopeWhere, notMerged } from '../customer-scope.js';
import { readBalanceState } from './customer-balance-ledger.repository.js';
import { resolveBillingCustomer } from './customer-billing.repository.js';
import { orderHasOpenConversion } from './package-conversion-order.repository.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BILLING_CURSOR =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z\|([0-9a-f-]{36})$/i;

export interface BillingListCursor {
  readonly at: string;
  readonly id: string;
}
export interface BillingListQuery {
  readonly after?: BillingListCursor | undefined;
  readonly limit: number;
}

export function encodeBillingCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`).toString('base64url');
}

/** undefined: malformed, not a real calendar instant or not a UUID (the caller answers 400). */
export function decodeBillingCursor(cursor: string): BillingListCursor | undefined {
  const m = BILLING_CURSOR.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (m === null || !UUID.test(m[8]!)) return undefined;
  const at = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`;
  const ms = `${at.slice(0, 23)}Z`;
  const parsed = new Date(ms);
  // Round trip: 2026-02-31 or year 0000 would otherwise reach PostgreSQL as 22008 (a 500).
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString() !== ms ||
    parsed.getUTCFullYear() < 2000
  ) {
    return undefined;
  }
  return { at, id: m[8]!.toLowerCase() };
}

export interface OrderLineItem {
  readonly id: string;
  readonly kind: 'service' | 'package' | 'product' | 'voucher';
  readonly serviceId: string | null;
  readonly serviceName: string | null;
  readonly customerPackageId: string | null;
  readonly packageTitle: string | null;
  readonly unitPriceVnd: number;
}

type OrderRow = {
  id: string;
  branchId: string;
  branchName: string;
  status: CustomerOrderStatus;
  cancelReason: string | null;
  version: number;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  totalVnd: string;
};

/** Shared order SELECT + line loading + mapping for the list and a single post-write read. */
async function loadOrderPage(tx: Tx, filter: SQL, limit: number): Promise<CustomerOrderList> {
  const { rows } = await tx.execute<OrderRow>(sql`
    SELECT o.id::text AS "id", o.branch_id::text AS "branchId", b.name AS "branchName",
           o.status AS "status", o.cancel_reason AS "cancelReason", o.version AS "version",
           o.created_by::text AS "createdBy", u.full_name AS "createdByName",
           to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
           coalesce((SELECT sum(i.unit_price_vnd * i.quantity) FROM customer_order_items i
             WHERE i.tenant_id = current_setting('app.tenant_id')::uuid AND i.order_id = o.id), 0)::text
             AS "totalVnd"
      FROM customer_orders o
      JOIN branches b ON b.tenant_id = current_setting('app.tenant_id')::uuid AND b.id = o.branch_id
      LEFT JOIN users u ON u.tenant_id = current_setting('app.tenant_id')::uuid AND u.id = o.created_by
     WHERE o.tenant_id = current_setting('app.tenant_id')::uuid
       AND (${filter})
     ORDER BY o.created_at DESC, o.id DESC
     LIMIT ${limit + 1}`);
  const page = rows.slice(0, limit);
  const linesByOrder = new Map<string, CustomerOrderItem[]>();
  for (const row of page) linesByOrder.set(row.id, []);
  const ids = page.map((row) => row.id);
  if (ids.length > 0) {
    const { rows: lines } = await tx.execute<{
      orderId: string;
      id: string;
      kind: 'service' | 'package' | 'product' | 'voucher';
      serviceId: string | null;
      serviceName: string | null;
      customerPackageId: string | null;
      packageTitle: string | null;
      productId: string | null;
      productName: string | null;
      voucherId: string | null;
      voucherName: string | null;
      faceValueVnd: string | null;
      validDays: number | null;
      unitPriceVnd: string;
      quantity: number;
    }>(sql`
      SELECT i.order_id::text AS "orderId", i.id::text AS "id", i.kind AS "kind",
             i.service_id::text AS "serviceId", s.name AS "serviceName",
             i.customer_package_id::text AS "customerPackageId", cp.title AS "packageTitle",
             i.product_id::text AS "productId", pr.name AS "productName",
             i.voucher_id::text AS "voucherId", i.voucher_name AS "voucherName",
             i.face_value_vnd::text AS "faceValueVnd", i.valid_days AS "validDays",
             i.unit_price_vnd::text AS "unitPriceVnd", i.quantity AS "quantity"
        FROM customer_order_items i
        LEFT JOIN services s
          ON s.tenant_id = current_setting('app.tenant_id')::uuid AND s.id = i.service_id
        LEFT JOIN customer_packages cp
          ON cp.tenant_id = current_setting('app.tenant_id')::uuid AND cp.id = i.customer_package_id
        LEFT JOIN products pr
          ON pr.tenant_id = current_setting('app.tenant_id')::uuid AND pr.id = i.product_id
       WHERE i.tenant_id = current_setting('app.tenant_id')::uuid
         AND i.order_id = ANY (${sql.param(ids)}::uuid[])
       ORDER BY i.order_id, i.id`);
    for (const line of lines) {
      linesByOrder.get(line.orderId)?.push({
        id: line.id,
        kind: line.kind,
        serviceId: line.serviceId,
        serviceName: line.serviceName,
        customerPackageId: line.customerPackageId,
        packageTitle: line.packageTitle,
        productId: line.productId,
        productName: line.productName,
        voucherId: line.voucherId,
        voucherName: line.voucherName,
        faceValueVnd: line.faceValueVnd === null ? null : vndFromText(line.faceValueVnd),
        validDays: line.validDays,
        unitPriceVnd: vndFromText(line.unitPriceVnd),
        quantity: line.quantity,
      });
    }
  }
  const items: CustomerOrder[] = page.map((row) => ({
    id: row.id,
    branchId: row.branchId,
    branchName: row.branchName,
    status: row.status,
    cancelReason: row.cancelReason,
    version: row.version,
    createdBy: row.createdBy,
    createdByName: row.createdByName,
    createdAt: row.createdAt,
    totalVnd: vndFromText(row.totalVnd),
    items: linesByOrder.get(row.id)!,
  }));
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: rows.length > limit && last ? encodeBillingCursor(last.createdAt, last.id) : null,
  };
}

export async function listOrders(
  tx: Tx,
  access: CustomerAccess,
  customerId: string,
  query: BillingListQuery,
): Promise<CustomerOrderList> {
  const kept = await resolveBillingCustomer(tx, access, customerId);
  const after = query.after
    ? sql`AND (o.created_at, o.id) < (${query.after.at}::timestamptz, ${query.after.id}::uuid)`
    : sql``;
  return loadOrderPage(
    tx,
    sql`o.customer_id = ANY (${customerLineage(sql`${kept}::uuid`)}) ${after}`,
    query.limit,
  );
}

export interface BranchOrderQuery {
  readonly branchId: string;
  /** Vietnam calendar days `YYYY-MM-DD`, inclusive. */
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly createdBy?: string | undefined;
  readonly after?: BillingListCursor | undefined;
  readonly limit: number;
}

/**
 * S25-05a: recent orders of one branch, newest first. Only orders whose kept (merge-followed)
 * customer is in the caller's customer.view scope; each carries that customer's id and a
 * phone-masked name. No phone column is read. An unknown branch or another tenant's id is empty.
 */
export async function listBranchOrders(
  tx: Tx,
  access: CustomerAccess,
  q: BranchOrderQuery,
): Promise<BranchOrderList> {
  const clauses: SQL[] = [
    sql`o.branch_id = ${q.branchId}::uuid`,
    sql`EXISTS (SELECT 1 FROM customers
      WHERE customers.tenant_id = current_setting('app.tenant_id')::uuid
        AND customers.id = (SELECT coalesce(c0.merged_into_id, c0.id) FROM customers c0
          WHERE c0.tenant_id = current_setting('app.tenant_id')::uuid AND c0.id = o.customer_id)
        AND ${notMerged} AND ${customerScopeWhere(access)})`,
  ];
  if (q.from !== undefined) {
    clauses.push(
      sql`o.created_at >= ((${q.from}::date)::timestamp AT TIME ZONE ${DISPLAY_TIME_ZONE})`,
    );
  }
  if (q.to !== undefined) {
    clauses.push(
      sql`o.created_at < (((${q.to}::date + 1))::timestamp AT TIME ZONE ${DISPLAY_TIME_ZONE})`,
    );
  }
  if (q.createdBy !== undefined) clauses.push(sql`o.created_by = ${q.createdBy}::uuid`);
  if (q.after !== undefined) {
    clauses.push(sql`(o.created_at, o.id) < (${q.after.at}::timestamptz, ${q.after.id}::uuid)`);
  }
  const page = await loadOrderPage(tx, sql.join(clauses, sql` AND `), q.limit);
  const ids = page.items.map((order) => order.id);
  if (ids.length === 0) return { items: [], nextCursor: page.nextCursor };
  const { rows } = await tx.execute<{
    orderId: string;
    customerId: string;
    nickname: string | null;
    fullName: string | null;
    displayName: string | null;
    customerCode: string | null;
  }>(sql`
    SELECT o.id::text AS "orderId", k.id::text AS "customerId", k.nickname,
           k.full_name AS "fullName", k.display_name AS "displayName",
           k.customer_code AS "customerCode"
      FROM customer_orders o
      JOIN customers c0
        ON c0.tenant_id = current_setting('app.tenant_id')::uuid AND c0.id = o.customer_id
      JOIN customers k
        ON k.tenant_id = current_setting('app.tenant_id')::uuid
       AND k.id = coalesce(c0.merged_into_id, c0.id)
     WHERE o.tenant_id = current_setting('app.tenant_id')::uuid
       AND o.id = ANY (${sql.param(ids)}::uuid[])`);
  const customerOf = new Map(rows.map((row) => [row.orderId, row]));
  const items: BranchOrder[] = page.items.map((order) => {
    const row = customerOf.get(order.id)!;
    return {
      ...order,
      customerId: row.customerId,
      customerName: customerListName(row, maskPhonesInText).label,
    };
  });
  return { items, nextCursor: page.nextCursor };
}

/**
 * The stored order with its lines, tenant-pinned. No access check: call it only after a scoped
 * write in the same transaction. Unknown or malformed ids throw the scoped 404.
 */
export async function readOrder(tx: Tx, orderId: string): Promise<CustomerOrder> {
  if (!UUID.test(orderId)) throw scopedNotFound();
  const { items } = await loadOrderPage(tx, sql`o.id = ${orderId}`, 1);
  return foundInScope(items);
}

type PaymentRow = {
  id: string;
  orderId: string | null;
  branchId: string;
  branchName: string;
  amountVnd: string;
  method: CustomerPaymentRecordMethod;
  kind: CustomerPaymentKind;
  reversesPaymentId: string | null;
  reason: string | null;
  actorUserId: string;
  actorName: string | null;
  createdAt: string;
  reversed: boolean;
};

/** Shared payment SELECT + mapping for the list and a single post-write read. */
async function loadPaymentPage(
  tx: Tx,
  filter: SQL,
  limit: number,
): Promise<{ items: CustomerPayment[]; nextCursor: string | null }> {
  const { rows } = await tx.execute<PaymentRow>(sql`
    SELECT p.id::text AS "id", p.order_id::text AS "orderId",
           p.branch_id::text AS "branchId", b.name AS "branchName",
           p.amount_vnd::text AS "amountVnd", p.method AS "method", p.kind AS "kind",
           p.reverses_payment_id::text AS "reversesPaymentId", p.reason AS "reason",
           p.actor_user_id::text AS "actorUserId", u.full_name AS "actorName",
           to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
           EXISTS (SELECT 1 FROM customer_payments r
             WHERE r.tenant_id = current_setting('app.tenant_id')::uuid
               AND r.reverses_payment_id = p.id) AS "reversed"
      FROM customer_payments p
      JOIN branches b ON b.tenant_id = current_setting('app.tenant_id')::uuid AND b.id = p.branch_id
      LEFT JOIN users u ON u.tenant_id = current_setting('app.tenant_id')::uuid AND u.id = p.actor_user_id
     WHERE p.tenant_id = current_setting('app.tenant_id')::uuid
       AND p.kind IN ('payment', 'reversal', 'credit')
       AND (${filter})
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT ${limit + 1}`);
  const page = rows.slice(0, limit);
  const items: CustomerPayment[] = page.map((row) => ({
    id: row.id,
    orderId: row.orderId,
    branchId: row.branchId,
    branchName: row.branchName,
    amountVnd: vndFromText(row.amountVnd),
    method: row.method,
    kind: row.kind,
    reversesPaymentId: row.reversesPaymentId,
    reason: row.reason,
    actorUserId: row.actorUserId,
    actorName: row.actorName,
    createdAt: row.createdAt,
    reversed: row.reversed,
  }));
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: rows.length > limit && last ? encodeBillingCursor(last.createdAt, last.id) : null,
  };
}

export async function listPayments(
  tx: Tx,
  access: CustomerAccess,
  customerId: string,
  query: BillingListQuery,
): Promise<{ items: CustomerPayment[]; nextCursor: string | null }> {
  const kept = await resolveBillingCustomer(tx, access, customerId);
  const after = query.after
    ? sql`AND (p.created_at, p.id) < (${query.after.at}::timestamptz, ${query.after.id}::uuid)`
    : sql``;
  return loadPaymentPage(
    tx,
    sql`p.customer_id = ANY (${customerLineage(sql`${kept}::uuid`)}) ${after}`,
    query.limit,
  );
}

/**
 * The stored payment, tenant-pinned. No access check: call it only after a scoped write or read
 * in the same transaction. Unknown or malformed ids throw the scoped 404.
 */
export async function readPayment(tx: Tx, paymentId: string): Promise<CustomerPayment> {
  if (!UUID.test(paymentId)) throw scopedNotFound();
  const { items } = await loadPaymentPage(tx, sql`p.id = ${paymentId}`, 1);
  return foundInScope(items);
}

/**
 * S33-05a: the return history of one order of the customer (cancelled orders included), newest
 * first, with the returned count per line over the whole ledger and why a cancel is refused
 * (Q-106). The reason is raw: the service masks phones. No cost is read and no lock is taken: the
 * cancel checks again under its own locks.
 */
export async function listOrderReturns(
  tx: Tx,
  access: CustomerAccess,
  customerId: string,
  orderId: string,
  query: BillingListQuery,
): Promise<OrderReturnList> {
  const kept = await resolveBillingCustomer(tx, access, customerId);
  if (!UUID.test(orderId)) throw scopedNotFound();
  const { rows: orders } = await tx.execute<{ status: CustomerOrderStatus }>(sql`
    SELECT o.status AS "status" FROM customer_orders o
     WHERE o.tenant_id = current_setting('app.tenant_id')::uuid AND o.id = ${orderId}::uuid
       AND o.customer_id = ANY (${customerLineage(sql`${kept}::uuid`)})`);
  const { status } = foundInScope(orders);
  const { rows: returned } = await tx.execute<{ orderItemId: string; quantity: number }>(sql`
    SELECT r.order_item_id::text AS "orderItemId", sum(r.quantity)::int AS "quantity"
      FROM customer_order_returns r
      JOIN customer_order_items i
        ON i.tenant_id = current_setting('app.tenant_id')::uuid AND i.id = r.order_item_id
     WHERE r.tenant_id = current_setting('app.tenant_id')::uuid AND i.order_id = ${orderId}::uuid
     GROUP BY r.order_item_id
     ORDER BY r.order_item_id`);
  const after = query.after
    ? sql`AND (r.created_at, r.id) < (${query.after.at}::timestamptz, ${query.after.id}::uuid)`
    : sql``;
  const { rows } = await tx.execute<{
    id: string;
    orderItemId: string;
    quantity: number;
    valueVnd: string;
    handling: CustomerReturnHandling | null;
    reason: string;
    actorName: string | null;
    createdAt: string;
  }>(sql`
    SELECT r.id::text AS "id", r.order_item_id::text AS "orderItemId", r.quantity AS "quantity",
           r.value_vnd::text AS "valueVnd", r.handling AS "handling", r.reason AS "reason",
           u.full_name AS "actorName",
           to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
      FROM customer_order_returns r
      JOIN customer_order_items i
        ON i.tenant_id = current_setting('app.tenant_id')::uuid AND i.id = r.order_item_id
      LEFT JOIN users u ON u.tenant_id = current_setting('app.tenant_id')::uuid AND u.id = r.actor_user_id
     WHERE r.tenant_id = current_setting('app.tenant_id')::uuid AND i.order_id = ${orderId}::uuid
       ${after}
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT ${query.limit + 1}`);
  const items: OrderReturnEntry[] = rows.slice(0, query.limit).map((row) => ({
    id: row.id,
    orderItemId: row.orderItemId,
    quantity: row.quantity,
    valueVnd: vndFromText(row.valueVnd),
    handling: row.handling,
    reason: row.reason,
    actorName: row.actorName,
    createdAt: row.createdAt,
  }));
  let cancelBlockedBy: OrderReturnList['cancelBlockedBy'] = null;
  if (status === 'active') {
    if (returned.length > 0) cancelBlockedBy = 'returned';
    else if (await orderHasOpenConversion(tx, orderId)) cancelBlockedBy = 'converted';
  }
  const last = items[items.length - 1];
  return {
    returned,
    cancelBlockedBy,
    items,
    nextCursor:
      rows.length > query.limit && last ? encodeBillingCursor(last.createdAt, last.id) : null,
  };
}

/**
 * Grant id -> snapshot name of the voucher line it came from (never the catalogue's current name),
 * over the whole lineage of `kept`. Grants of other sources have no entry.
 */
async function voucherNamesByGrant(tx: Tx, kept: string): Promise<Map<string, string>> {
  const { rows } = await tx.execute<{ id: string; name: string }>(sql`
    SELECT g.id::text AS "id", i.voucher_name AS "name"
    FROM customer_payments g
    JOIN customer_order_items i
      ON i.tenant_id = g.tenant_id AND i.id = g.order_item_id AND i.kind = 'voucher'
    WHERE g.tenant_id = current_setting('app.tenant_id')::uuid
      AND g.kind = 'grant'
      AND g.customer_id = ANY (${customerLineage(sql`${kept}::uuid`)})`);
  return new Map(rows.map(({ id, name }) => [id, maskPhonesInText(name)]));
}

export async function customerBalance(
  tx: Tx,
  access: CustomerAccess,
  customerId: string,
): Promise<BillingSummary> {
  const kept = await resolveBillingCustomer(tx, access, customerId);
  const { rows } = await tx.execute<{ orderedVnd: string; collectedVnd: string }>(sql`
    SELECT
      coalesce((SELECT sum(i.unit_price_vnd * i.quantity)
        FROM customer_order_items i
        JOIN customer_orders o
          ON o.tenant_id = current_setting('app.tenant_id')::uuid AND o.id = i.order_id
        WHERE i.tenant_id = current_setting('app.tenant_id')::uuid
          AND o.tenant_id = current_setting('app.tenant_id')::uuid
          AND o.status = 'active'
          AND o.customer_id = ANY (${customerLineage(sql`${kept}::uuid`)})
      ), 0)::text AS "orderedVnd",
      coalesce((SELECT
          coalesce(sum(p.amount_vnd) FILTER (WHERE p.kind = 'payment'), 0)
          - coalesce(sum(p.amount_vnd) FILTER (WHERE p.kind = 'reversal'), 0)
        FROM customer_payments p
        WHERE p.tenant_id = current_setting('app.tenant_id')::uuid
          AND p.customer_id = ANY (${customerLineage(sql`${kept}::uuid`)})
      ), 0)::text AS "collectedVnd"`);
  const row = rows[0]!;
  const summary = balanceSummary(await readBalanceState(tx, kept));
  const view = billingBalanceView(summary);
  const voucherNames = await voucherNamesByGrant(tx, kept);
  return {
    ...debtFromTotals(
      vndFromText(row.orderedVnd),
      vndFromText(row.collectedVnd),
      summary.grantAppliedVnd,
    ),
    creditAvailableVnd: summary.availableVnd,
    ...view,
    grants: view.grants.map((grant) => ({
      ...grant,
      voucherName: voucherNames.get(grant.id) ?? null,
    })),
  };
}
