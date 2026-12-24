// S20-04a: order history of the signed-in portal customer. Call only with the customerId of an
// authenticated portal session, never one taken from the client. Runs in the caller's withTenant;
// every table is tenant-pinned. Selects no staff id or name and no cancel reason.
import {
  balanceSummary,
  maskPhonesInText,
  netCollectedVnd,
  orderPaidVnd,
  type PortalBalanceEntry,
  type PortalBalanceView,
  type PortalOrder,
  type PortalOrderTab,
  type PortalPayment,
  type PortalTreatmentHistoryEntry,
  portalBalanceView,
  vndFromText,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { customerLineage } from '../customer-merge.repository.js';
import { type BillingListQuery, encodeBillingCursor } from './customer-billing-read.repository.js';
import { readBalanceState } from './customer-balance-ledger.repository.js';

const tenant = sql`current_setting('app.tenant_id')::uuid`;
const isoMicros = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

type OrderLineRow = {
  orderId: string;
  id: string;
  kind: 'service' | 'package' | 'product' | 'voucher';
  name: string | null;
  unitPriceVnd: string;
  quantity: number;
};

async function orderLinesByOrder(
  tx: Tx,
  orderIds: readonly string[],
): Promise<Map<string, PortalOrder['items']>> {
  const linesByOrder = new Map<string, PortalOrder['items']>();
  for (const id of orderIds) linesByOrder.set(id, []);
  if (orderIds.length === 0) return linesByOrder;
  const { rows } = await tx.execute<OrderLineRow>(sql`
    SELECT i.order_id::text AS "orderId", i.id::text AS "id", i.kind AS "kind",
           coalesce(s.name, pr.name, cp.title, i.voucher_name) AS "name",
           i.unit_price_vnd::text AS "unitPriceVnd", i.quantity AS "quantity"
      FROM customer_order_items i
      LEFT JOIN services s
        ON s.tenant_id = ${tenant} AND s.id = i.service_id
      LEFT JOIN products pr
        ON pr.tenant_id = ${tenant} AND pr.id = i.product_id
      LEFT JOIN customer_packages cp
        ON cp.tenant_id = ${tenant} AND cp.id = i.customer_package_id
     WHERE i.tenant_id = ${tenant}
       AND i.order_id = ANY (${sql.param(orderIds)}::uuid[])
     ORDER BY i.order_id, i.id`);
  for (const line of rows) {
    linesByOrder.get(line.orderId)?.push({
      id: line.id,
      kind: line.kind,
      name: line.name === null ? null : maskPhonesInText(line.name),
      unitPriceVnd: vndFromText(line.unitPriceVnd),
      quantity: line.quantity,
    });
  }
  return linesByOrder;
}

type PaymentRow = {
  id: string;
  orderId: string | null;
  branchName: string;
  amountVnd: string;
  method: PortalPayment['method'];
  kind: PortalPayment['kind'];
  createdAt: string;
  reversed: boolean;
};

const paymentColumns = sql`
  p.id::text AS "id", p.order_id::text AS "orderId", b.name AS "branchName",
  p.amount_vnd::text AS "amountVnd", p.method AS "method", p.kind AS "kind",
  ${isoMicros(sql`p.created_at`)} AS "createdAt",
  EXISTS (SELECT 1 FROM customer_payments r
    WHERE r.tenant_id = ${tenant} AND r.reverses_payment_id = p.id) AS "reversed"`;

function paymentOf(row: PaymentRow, items: PortalOrder['items']): PortalPayment {
  return {
    id: row.id,
    orderId: row.orderId,
    branchName: maskPhonesInText(row.branchName),
    amountVnd: vndFromText(row.amountVnd),
    method: row.method,
    kind: row.kind,
    createdAt: row.createdAt,
    reversed: row.reversed,
    orderItems: items.map(({ kind, name, quantity }) => ({ kind, name, quantity })),
  };
}

async function paymentsByOrder(
  tx: Tx,
  orderIds: readonly string[],
  linesByOrder: Map<string, PortalOrder['items']>,
): Promise<Map<string, PortalPayment[]>> {
  const byOrder = new Map<string, PortalPayment[]>();
  for (const id of orderIds) byOrder.set(id, []);
  if (orderIds.length === 0) return byOrder;
  const { rows } = await tx.execute<PaymentRow>(sql`
    SELECT ${paymentColumns}
      FROM customer_payments p
      JOIN branches b ON b.tenant_id = ${tenant} AND b.id = p.branch_id
     WHERE p.tenant_id = ${tenant}
       AND p.order_id = ANY (${sql.param(orderIds)}::uuid[])
     ORDER BY p.order_id, p.created_at DESC, p.id DESC`);
  for (const row of rows) {
    if (row.orderId === null) continue;
    byOrder.get(row.orderId)?.push(paymentOf(row, linesByOrder.get(row.orderId) ?? []));
  }
  return byOrder;
}

export async function listOwnOrders(
  tx: Tx,
  customerId: string,
  query: BillingListQuery & { readonly tab?: PortalOrderTab | undefined },
): Promise<{ items: PortalOrder[]; nextCursor: string | null }> {
  const after = query.after
    ? sql`AND (o.created_at, o.id) < (${query.after.at}::timestamptz, ${query.after.id}::uuid)`
    : sql``;
  const tab =
    query.tab === 'product'
      ? sql`AND EXISTS (SELECT 1 FROM customer_order_items i
          JOIN products pr
            ON pr.tenant_id = ${tenant} AND pr.id = i.product_id AND pr.kind = 'retail'
          WHERE i.tenant_id = ${tenant} AND i.order_id = o.id AND i.kind = 'product')`
      : query.tab === 'treatment'
        ? sql`AND EXISTS (SELECT 1 FROM customer_order_items i
            WHERE i.tenant_id = ${tenant} AND i.order_id = o.id
              AND i.kind IN ('service', 'package'))`
        : sql``;
  const { rows } = await tx.execute<{
    id: string;
    branchName: string;
    status: PortalOrder['status'];
    createdAt: string;
    totalVnd: string;
  }>(sql`
    SELECT o.id::text AS "id", b.name AS "branchName", o.status AS "status",
           ${isoMicros(sql`o.created_at`)} AS "createdAt",
           coalesce((SELECT sum(i.unit_price_vnd * i.quantity) FROM customer_order_items i
             WHERE i.tenant_id = ${tenant} AND i.order_id = o.id), 0)::text
             AS "totalVnd"
      FROM customer_orders o
      JOIN branches b ON b.tenant_id = ${tenant} AND b.id = o.branch_id
     WHERE o.tenant_id = ${tenant}
       AND o.customer_id = ANY (${customerLineage(sql`${customerId}::uuid`)})
       ${tab}
       ${after}
     ORDER BY o.created_at DESC, o.id DESC
     LIMIT ${query.limit + 1}`);
  const page = rows.slice(0, query.limit);
  const ids = page.map((row) => row.id);
  const linesByOrder = await orderLinesByOrder(tx, ids);
  const payments = await paymentsByOrder(tx, ids, linesByOrder);
  const items: PortalOrder[] = page.map((row) => {
    const totalVnd = vndFromText(row.totalVnd);
    const linked = payments.get(row.id) ?? [];
    const collectedVnd = row.status === 'active' ? orderPaidVnd(linked) : netCollectedVnd(linked);
    return {
      id: row.id,
      branchName: maskPhonesInText(row.branchName),
      status: row.status,
      createdAt: row.createdAt,
      totalVnd,
      paidVnd: Math.max(0, collectedVnd),
      remainingVnd: row.status === 'active' ? totalVnd - collectedVnd : 0,
      payments: linked,
      items: linesByOrder.get(row.id)!,
    };
  });
  const last = items[items.length - 1];
  return {
    items,
    nextCursor:
      rows.length > query.limit && last ? encodeBillingCursor(last.createdAt, last.id) : null,
  };
}

/** Sum of the lines of the customer's active orders (cancelled orders do not count). */
export async function ownTotalSpentVnd(tx: Tx, customerId: string): Promise<number> {
  const { rows } = await tx.execute<{ total: string }>(sql`
    SELECT coalesce(sum(i.unit_price_vnd * i.quantity), 0)::text AS "total"
      FROM customer_order_items i
      JOIN customer_orders o
        ON o.tenant_id = ${tenant} AND o.id = i.order_id
     WHERE i.tenant_id = ${tenant}
       AND o.status = 'active'
       AND o.customer_id = ANY (${customerLineage(sql`${customerId}::uuid`)})`);
  return vndFromText(rows[0]!.total);
}

/**
 * The customer's usable balance (S32-03): the total (unallocated cash plus open grants) and its two
 * sources. Totals only, never the grant list.
 */
export async function ownBalanceView(tx: Tx, customerId: string): Promise<PortalBalanceView> {
  return portalBalanceView(balanceSummary(await readBalanceState(tx, customerId)));
}

/**
 * Cash collected and returned by the customer (merged profiles included): payment and reversal
 * rows only. Applied credit (`kind = 'credit'`) moved no money into the spa and belongs to the
 * order tree in the Thanh toán tab, not to the payment history.
 */
export async function listOwnPayments(
  tx: Tx,
  customerId: string,
  query: BillingListQuery,
): Promise<{ items: PortalPayment[]; nextCursor: string | null }> {
  const after = query.after
    ? sql`AND (p.created_at, p.id) < (${query.after.at}::timestamptz, ${query.after.id}::uuid)`
    : sql``;
  const { rows } = await tx.execute<PaymentRow>(sql`
    SELECT ${paymentColumns}
      FROM customer_payments p
      JOIN branches b ON b.tenant_id = ${tenant} AND b.id = p.branch_id
     WHERE p.tenant_id = ${tenant}
       AND p.customer_id = ANY (${customerLineage(sql`${customerId}::uuid`)})
       AND p.kind IN ('payment', 'reversal')
       ${after}
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT ${query.limit + 1}`);
  const page = rows.slice(0, query.limit);
  const orderIds = [...new Set(page.flatMap((row) => (row.orderId === null ? [] : [row.orderId])))];
  const linesByOrder = await orderLinesByOrder(tx, orderIds);
  const items: PortalPayment[] = page.map((row) =>
    paymentOf(row, row.orderId === null ? [] : (linesByOrder.get(row.orderId) ?? [])),
  );
  const last = items[items.length - 1];
  return {
    items,
    nextCursor:
      rows.length > query.limit && last ? encodeBillingCursor(last.createdAt, last.id) : null,
  };
}

/**
 * S33-06e: each time balance was granted, spent, expired or voided for the customer (merged profiles
 * included). Cash collected is in the payment history, not here. Selects no reason, staff, grant link
 * or order id.
 */
export async function listOwnBalanceEntries(
  tx: Tx,
  customerId: string,
  query: BillingListQuery,
): Promise<{ items: PortalBalanceEntry[]; nextCursor: string | null }> {
  const after = query.after
    ? sql`AND (p.created_at, p.id) < (${query.after.at}::timestamptz, ${query.after.id}::uuid)`
    : sql``;
  const { rows } = await tx.execute<Omit<PortalBalanceEntry, 'amountVnd'> & { amountVnd: string }>(
    sql`
    SELECT p.id::text AS "id",
           CASE p.kind WHEN 'grant' THEN 'grant' WHEN 'credit' THEN 'spend'
             ELSE p.close_reason END AS "kind",
           coalesce(p.grant_source, g.grant_source) AS "source",
           p.amount_vnd::text AS "amountVnd",
           ${isoMicros(sql`p.created_at`)} AS "at",
           b.name AS "branchName",
           coalesce(p.expires_on, g.expires_on)::text AS "expiresOn",
           coalesce(p.kind = 'credit' AND o.status = 'cancelled', false) AS "orderCancelled"
      FROM customer_payments p
      JOIN branches b ON b.tenant_id = ${tenant} AND b.id = p.branch_id
      LEFT JOIN customer_payments g ON g.tenant_id = ${tenant} AND g.id = p.grant_id
      LEFT JOIN customer_orders o ON o.tenant_id = ${tenant} AND o.id = p.order_id
     WHERE p.tenant_id = ${tenant}
       AND p.customer_id = ANY (${customerLineage(sql`${customerId}::uuid`)})
       AND p.kind IN ('grant', 'grant_close', 'credit')
       ${after}
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT ${query.limit + 1}`,
  );
  const items: PortalBalanceEntry[] = rows.slice(0, query.limit).map((row) => ({
    ...row,
    amountVnd: vndFromText(row.amountVnd),
    branchName: maskPhonesInText(row.branchName),
  }));
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: rows.length > query.limit && last ? encodeBillingCursor(last.at, last.id) : null,
  };
}

/** Purchased packages plus completed single-service appointments not covered by a package. */
export async function listOwnTreatmentHistory(
  tx: Tx,
  customerId: string,
  query: BillingListQuery,
): Promise<{ items: PortalTreatmentHistoryEntry[]; nextCursor: string | null }> {
  const lineage = customerLineage(sql`${customerId}::uuid`);
  const after = query.after
    ? sql`AND (h.at, h.id) < (${query.after.at}::timestamptz, ${query.after.id}::uuid)`
    : sql``;
  const { rows } = await tx.execute<{
    id: string;
    kind: PortalTreatmentHistoryEntry['kind'];
    name: string | null;
    branchName: string;
    at: string;
    priceVnd: string | null;
    status: PortalTreatmentHistoryEntry['status'];
    packageId: string | null;
  }>(sql`
    WITH history AS (
      SELECT i.id AS id, 'package'::text AS kind, cp.title AS name, b.name AS branch_name,
             o.created_at AS at, i.unit_price_vnd AS price_vnd,
             coalesce(cp.status, o.status) AS status,
             CASE WHEN cp.status <> 'cancelled' THEN cp.id END AS package_id
        FROM customer_order_items i
        JOIN customer_orders o ON o.tenant_id = ${tenant} AND o.id = i.order_id
        JOIN branches b ON b.tenant_id = ${tenant} AND b.id = o.branch_id
        LEFT JOIN customer_packages cp
          ON cp.tenant_id = ${tenant} AND cp.id = i.customer_package_id
       WHERE i.tenant_id = ${tenant} AND i.kind = 'package'
         AND o.customer_id = ANY (${lineage})
      UNION ALL
      SELECT a.id AS id, 'appointment'::text AS kind, s.name AS name, b.name AS branch_name,
             a.starts_at AS at, NULL::bigint AS price_vnd, 'completed'::text AS status,
             NULL::uuid AS package_id
        FROM appointments a
        JOIN services s ON s.tenant_id = ${tenant} AND s.id = a.service_id
        JOIN branches b ON b.tenant_id = ${tenant} AND b.id = a.branch_id
       WHERE a.tenant_id = ${tenant} AND a.status = 'completed'
         AND a.customer_id = ANY (${lineage})
         AND NOT EXISTS (
           SELECT 1 FROM customer_package_usages u
            WHERE u.tenant_id = ${tenant} AND u.appointment_id = a.id AND u.kind = 'auto'
              AND NOT EXISTS (SELECT 1 FROM customer_package_usages r
                WHERE r.tenant_id = u.tenant_id AND r.reverses_usage_id = u.id))
    )
    SELECT h.id::text AS "id", h.kind AS "kind", h.name AS "name",
           h.branch_name AS "branchName", ${isoMicros(sql`h.at`)} AS "at",
           h.price_vnd::text AS "priceVnd", h.status AS "status",
           h.package_id::text AS "packageId"
      FROM history h
     WHERE true ${after}
     ORDER BY h.at DESC, h.id DESC
     LIMIT ${query.limit + 1}`);
  const page = rows.slice(0, query.limit);
  const items: PortalTreatmentHistoryEntry[] = page.map((row) => ({
    id: row.id,
    kind: row.kind,
    name: row.name === null ? null : maskPhonesInText(row.name),
    branchName: maskPhonesInText(row.branchName),
    at: row.at,
    priceVnd: row.priceVnd === null ? null : vndFromText(row.priceVnd),
    status: row.status,
    packageId: row.packageId,
  }));
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: rows.length > query.limit && last ? encodeBillingCursor(last.at, last.id) : null,
  };
}
