// S20-04a: order history of the signed-in portal customer. Call only with the customerId of an
// authenticated portal session, never one taken from the client. Runs in the caller's withTenant;
// every table is tenant-pinned. Selects no staff id or name and no cancel reason.
import {
  type PortalOrder,
  type PortalOrderTab,
  type PortalPayment,
  vndFromText,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { customerLineage } from '../customer-merge.repository.js';
import { type BillingListQuery, encodeBillingCursor } from './customer-billing-read.repository.js';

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
          WHERE i.tenant_id = current_setting('app.tenant_id')::uuid AND i.order_id = o.id
            AND i.kind = 'product')`
      : query.tab === 'treatment'
        ? sql`AND EXISTS (SELECT 1 FROM customer_order_items i
            WHERE i.tenant_id = current_setting('app.tenant_id')::uuid AND i.order_id = o.id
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
           to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
           coalesce((SELECT sum(i.unit_price_vnd * i.quantity) FROM customer_order_items i
             WHERE i.tenant_id = current_setting('app.tenant_id')::uuid AND i.order_id = o.id), 0)::text
             AS "totalVnd"
      FROM customer_orders o
      JOIN branches b ON b.tenant_id = current_setting('app.tenant_id')::uuid AND b.id = o.branch_id
     WHERE o.tenant_id = current_setting('app.tenant_id')::uuid
       AND o.customer_id = ANY (${customerLineage(sql`${customerId}::uuid`)})
       ${tab}
       ${after}
     ORDER BY o.created_at DESC, o.id DESC
     LIMIT ${query.limit + 1}`);
  const page = rows.slice(0, query.limit);
  const linesByOrder = new Map<string, PortalOrder['items']>();
  for (const row of page) linesByOrder.set(row.id, []);
  const ids = page.map((row) => row.id);
  if (ids.length > 0) {
    const { rows: lines } = await tx.execute<{
      orderId: string;
      id: string;
      kind: 'service' | 'package' | 'product';
      name: string | null;
      unitPriceVnd: string;
      quantity: number;
    }>(sql`
      SELECT i.order_id::text AS "orderId", i.id::text AS "id", i.kind AS "kind",
             coalesce(s.name, pr.name) AS "name", i.unit_price_vnd::text AS "unitPriceVnd",
             i.quantity AS "quantity"
        FROM customer_order_items i
        LEFT JOIN services s
          ON s.tenant_id = current_setting('app.tenant_id')::uuid AND s.id = i.service_id
        LEFT JOIN products pr
          ON pr.tenant_id = current_setting('app.tenant_id')::uuid AND pr.id = i.product_id
       WHERE i.tenant_id = current_setting('app.tenant_id')::uuid
         AND i.order_id = ANY (${sql.param(ids)}::uuid[])
       ORDER BY i.order_id, i.id`);
    for (const line of lines) {
      linesByOrder.get(line.orderId)?.push({
        id: line.id,
        kind: line.kind,
        name: line.kind === 'package' ? null : line.name,
        unitPriceVnd: vndFromText(line.unitPriceVnd),
        quantity: line.quantity,
      });
    }
  }
  const items: PortalOrder[] = page.map((row) => ({
    id: row.id,
    branchName: row.branchName,
    status: row.status,
    createdAt: row.createdAt,
    totalVnd: vndFromText(row.totalVnd),
    items: linesByOrder.get(row.id)!,
  }));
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
        ON o.tenant_id = current_setting('app.tenant_id')::uuid AND o.id = i.order_id
     WHERE i.tenant_id = current_setting('app.tenant_id')::uuid
       AND o.status = 'active'
       AND o.customer_id = ANY (${customerLineage(sql`${customerId}::uuid`)})`);
  return vndFromText(rows[0]!.total);
}

/** Payments and reversals of the customer (merged profiles included); no staff, reason or link. */
export async function listOwnPayments(
  tx: Tx,
  customerId: string,
  query: BillingListQuery,
): Promise<{ items: PortalPayment[]; nextCursor: string | null }> {
  const after = query.after
    ? sql`AND (p.created_at, p.id) < (${query.after.at}::timestamptz, ${query.after.id}::uuid)`
    : sql``;
  const { rows } = await tx.execute<{
    id: string;
    orderId: string | null;
    branchName: string;
    amountVnd: string;
    method: PortalPayment['method'];
    kind: PortalPayment['kind'];
    createdAt: string;
    reversed: boolean;
  }>(sql`
    SELECT p.id::text AS "id", p.order_id::text AS "orderId", b.name AS "branchName",
           p.amount_vnd::text AS "amountVnd", p.method AS "method", p.kind AS "kind",
           to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
           EXISTS (SELECT 1 FROM customer_payments r
             WHERE r.tenant_id = current_setting('app.tenant_id')::uuid
               AND r.reverses_payment_id = p.id) AS "reversed"
      FROM customer_payments p
      JOIN branches b ON b.tenant_id = current_setting('app.tenant_id')::uuid AND b.id = p.branch_id
     WHERE p.tenant_id = current_setting('app.tenant_id')::uuid
       AND p.customer_id = ANY (${customerLineage(sql`${customerId}::uuid`)})
       ${after}
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT ${query.limit + 1}`);
  const items: PortalPayment[] = rows.slice(0, query.limit).map((row) => ({
    ...row,
    amountVnd: vndFromText(row.amountVnd),
  }));
  const last = items[items.length - 1];
  return {
    items,
    nextCursor:
      rows.length > query.limit && last ? encodeBillingCursor(last.createdAt, last.id) : null,
  };
}
