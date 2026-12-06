// S8-11a; migration 0084. Warehouse coverage supplements forced tenant RLS.
import {
  purchaseOrderCode,
  type PurchaseOrder,
  type PurchaseOrderAction,
  type PurchaseOrderReceiptLot,
  type PurchaseOrderReceiptLotQuery,
  type PurchaseOrderSummary,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { badRequest, type Coverage, isUuid, rowsOf } from './inventory-access.js';

const covered = (cov: Coverage) =>
  cov.all ? sql`true` : sql`w.branch_id = ANY(${sql.param(cov.branchIds)}::uuid[])`;
const COLUMNS = sql`po.id::text AS id, po.tenant_id::text AS "tenantId", po.code,
  po.supplier_id::text AS "supplierId", po.warehouse_id::text AS "warehouseId", po.status,
  po.note, po.created_by::text AS "createdBy", po.approved_by::text AS "approvedBy",
  po.cancelled_by::text AS "cancelledBy", po.cancel_reason AS "cancelReason",
  po.closed_short AS "closedShort", po.close_reason AS "closeReason", po.version,
  to_char(po.approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "approvedAt",
  to_char(po.cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "cancelledAt",
  to_char(po.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "completedAt",
  to_char(po.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  to_char(po.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt",
  (SELECT count(*)::int FROM purchase_order_lines l WHERE l.purchase_order_id = po.id) AS "lineCount"`;
export type OrderQuery = {
  status?: PurchaseOrderSummary['status'] | undefined;
  supplierId?: string | undefined;
  warehouseId?: string | undefined;
  limit: number;
  cursorId?: string;
};
export async function listOrders(tx: Tx, cov: Coverage, q: OrderQuery) {
  if (q.cursorId && !(await findOrder(tx, q.cursorId, cov))) throw badRequest();
  return rowsOf<PurchaseOrderSummary>(
    tx,
    sql`SELECT ${COLUMNS}
    FROM purchase_orders po JOIN warehouses w ON w.tenant_id = po.tenant_id AND w.id = po.warehouse_id
    WHERE ${covered(cov)} AND (${q.status ?? null}::text IS NULL OR po.status = ${q.status ?? null})
      AND (${q.supplierId ?? null}::uuid IS NULL OR po.supplier_id = ${q.supplierId ?? null}::uuid)
      AND (${q.warehouseId ?? null}::uuid IS NULL OR po.warehouse_id = ${q.warehouseId ?? null}::uuid)
      ${q.cursorId ? sql`AND (po.created_at, po.id) < (SELECT created_at, id FROM purchase_orders WHERE id = ${q.cursorId}::uuid)` : sql``}
    ORDER BY po.created_at DESC, po.id DESC LIMIT ${q.limit + 1}`,
  );
}
export async function findOrder(tx: Tx, id: string, cov: Coverage, lock = false) {
  if (!isUuid(id)) return undefined;
  return (
    await rowsOf<PurchaseOrderSummary>(
      tx,
      sql`SELECT ${COLUMNS}
    FROM purchase_orders po JOIN warehouses w ON w.tenant_id = po.tenant_id AND w.id = po.warehouse_id
    WHERE po.id = ${id}::uuid AND ${covered(cov)} ${lock ? sql`FOR UPDATE OF po` : sql``}`,
    )
  )[0];
}
export async function readReceiptLot(
  tx: Tx,
  orderId: string,
  cov: Coverage,
  query: PurchaseOrderReceiptLotQuery,
) {
  // Lot metadata is tenant/product-wide; warehouse access is bound through the order.
  return (
    await rowsOf<PurchaseOrderReceiptLot & { warehouseStatus: string; productStatus: string }>(
      tx,
      sql`SELECT w.status AS "warehouseStatus", p.status AS "productStatus",
        (lot.product_id IS NOT NULL) AS "exists", lot.expiry_date::text AS "expiryDate"
      FROM purchase_orders po
      JOIN warehouses w ON w.tenant_id = po.tenant_id AND w.id = po.warehouse_id
      JOIN purchase_order_lines line ON line.tenant_id = po.tenant_id
        AND line.purchase_order_id = po.id AND line.warehouse_id = w.id
      JOIN products p ON p.tenant_id = line.tenant_id AND p.id = line.product_id
      LEFT JOIN stock_lots lot ON lot.tenant_id = p.tenant_id AND lot.product_id = p.id
        AND lot.lot_code = ${query.lotCode}
      WHERE po.id = ${orderId}::uuid AND p.id = ${query.productId}::uuid AND ${covered(cov)}
      LIMIT 1`,
    )
  )[0];
}
export function readLines(tx: Tx, id: string) {
  return rowsOf<PurchaseOrder['lines'][number]>(
    tx,
    sql`SELECT id::text AS id, line_no AS "lineNo",
    product_id::text AS "productId", ordered_unit AS "orderedUnit",
    ordered_unit_factor::text AS "orderedUnitFactor", ordered_entered_quantity::text AS "orderedEnteredQuantity",
    ordered_quantity::text AS "orderedQuantity", received_quantity::text AS "receivedQuantity"
    FROM purchase_order_lines WHERE purchase_order_id = ${id}::uuid ORDER BY line_no`,
  );
}
export async function readOrder(tx: Tx, row: PurchaseOrderSummary) {
  return { ...row, lines: await readLines(tx, row.id) };
}

// Writers of received_quantity must hold the order lock and its line locks in id order.
export function lockLines(tx: Tx, orderId: string) {
  return rowsOf<{
    id: string;
    productId: string;
    orderedQuantity: string;
    receivedQuantity: string;
  }>(
    tx,
    sql`SELECT id::text AS id, product_id::text AS "productId",
      ordered_quantity::text AS "orderedQuantity", received_quantity::text AS "receivedQuantity"
      FROM purchase_order_lines WHERE purchase_order_id = ${orderId}::uuid ORDER BY id FOR UPDATE`,
  );
}
export function movementTotals(tx: Tx, documentId: string) {
  return rowsOf<{ lineId: string; quantity: string }>(
    tx,
    sql`SELECT purchase_order_line_id::text AS "lineId", sum(quantity)::text AS quantity
      FROM stock_movements WHERE document_id = ${documentId}::uuid
      GROUP BY purchase_order_line_id ORDER BY purchase_order_line_id`,
  );
}
export async function addReceived(tx: Tx, lineId: string, quantity: string) {
  return (
    await rowsOf<{ id: string }>(
      tx,
      sql`UPDATE purchase_order_lines
    SET received_quantity = received_quantity + ${quantity}::numeric, updated_at = now()
    WHERE id = ${lineId}::uuid AND received_quantity + ${quantity}::numeric <= ordered_quantity
    RETURNING id`,
    )
  )[0];
}
export async function finishReceipt(tx: Tx, orderId: string) {
  return (
    await rowsOf<{ status: 'completed' | 'partially_received' }>(
      tx,
      sql`UPDATE purchase_orders
    SET status = CASE WHEN totals.complete THEN 'completed' ELSE 'partially_received' END,
      completed_at = CASE WHEN totals.complete THEN now() ELSE NULL END,
      version = version + 1, updated_at = now()
    FROM (SELECT bool_and(received_quantity = ordered_quantity) AS complete
      FROM purchase_order_lines WHERE purchase_order_id = ${orderId}::uuid) totals
    WHERE id = ${orderId}::uuid RETURNING status`,
    )
  )[0]!;
}

export async function lockWarehouse(tx: Tx, id: string) {
  return (
    await rowsOf<{ status: string }>(
      tx,
      sql`SELECT status FROM warehouses WHERE id = ${id}::uuid ORDER BY id FOR SHARE`,
    )
  )[0];
}
export async function lockSupplier(tx: Tx, id: string) {
  return (
    await rowsOf<{ status: string }>(
      tx,
      sql`SELECT status FROM suppliers WHERE id = ${id}::uuid ORDER BY id FOR SHARE`,
    )
  )[0];
}
export async function lockProducts(tx: Tx, ids: string[]) {
  const products = await rowsOf<{ id: string; status: string; baseUnit: string }>(
    tx,
    sql`SELECT id::text AS id, status, base_unit AS "baseUnit" FROM products
      WHERE id = ANY(${sql.param(ids)}::uuid[]) ORDER BY id FOR SHARE`,
  );
  // Unit edits hold the parent product FOR UPDATE, so these factors stay stable under its lock.
  const units = await rowsOf<{ productId: string; name: string; factor: string }>(
    tx,
    sql`SELECT product_id::text AS "productId", name, factor::text AS factor FROM product_units
      WHERE product_id = ANY(${sql.param(ids)}::uuid[]) ORDER BY id`,
  );
  return { products, units };
}
export async function insertOrder(
  tx: Tx,
  input: { supplierId: string; warehouseId: string; userId: string; note: string | null },
) {
  const id = uuidv7();
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = purchaseOrderCode(new Date(), randomBytes(3));
    const [row] = await rowsOf<{ id: string }>(
      tx,
      sql`INSERT INTO purchase_orders (id, tenant_id, code, supplier_id, warehouse_id, created_by, note)
        VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${code},
          ${input.supplierId}::uuid, ${input.warehouseId}::uuid, ${input.userId}::uuid, ${input.note})
        ON CONFLICT ON CONSTRAINT purchase_orders_code_key DO NOTHING RETURNING id`,
    );
    if (row) return row.id;
  }
  throw new Error('purchase order code generation exhausted');
}
export type DraftLine = Pick<
  PurchaseOrder['lines'][number],
  'productId' | 'orderedUnit' | 'orderedUnitFactor' | 'orderedEnteredQuantity' | 'orderedQuantity'
>;
export async function insertLines(tx: Tx, id: string, warehouseId: string, lines: DraftLine[]) {
  const values = lines.map(
    (line, index) => sql`(${uuidv7()}::uuid,
    current_setting('app.tenant_id')::uuid, ${id}::uuid, ${warehouseId}::uuid, ${index + 1},
    ${line.productId}::uuid, ${line.orderedUnit}, ${line.orderedUnitFactor}::numeric,
    ${line.orderedEnteredQuantity}::numeric, ${line.orderedQuantity}::numeric)`,
  );
  await tx.execute(sql`INSERT INTO purchase_order_lines
    (id, tenant_id, purchase_order_id, warehouse_id, line_no, product_id, ordered_unit,
      ordered_unit_factor, ordered_entered_quantity, ordered_quantity)
    VALUES ${sql.join(values, sql`, `)}`);
}
export async function deleteLines(tx: Tx, id: string) {
  await tx.execute(sql`DELETE FROM purchase_order_lines WHERE purchase_order_id = ${id}::uuid`);
}
export async function updateDraft(
  tx: Tx,
  id: string,
  version: number,
  notePatch: { set: boolean; value: string | null },
) {
  return (
    await rowsOf<{ id: string }>(
      tx,
      sql`UPDATE purchase_orders
      SET note = CASE WHEN ${notePatch.set} THEN ${notePatch.value}::text ELSE note END,
        version = version + 1, updated_at = now()
      WHERE id = ${id}::uuid AND version = ${version} AND status = 'draft' RETURNING id`,
    )
  )[0];
}

export async function requiresSecondApprover(tx: Tx) {
  const [row] = await rowsOf<{ requireSecondApprover: boolean }>(
    tx,
    sql`SELECT require_second_approver AS "requireSecondApprover" FROM inventory_settings`,
  );
  return row?.requireSecondApprover ?? false;
}

export async function countLines(tx: Tx, orderId: string) {
  const [row] = await rowsOf<{ count: number }>(
    tx,
    sql`SELECT count(*)::int AS count FROM purchase_order_lines WHERE purchase_order_id = ${orderId}::uuid`,
  );
  return row?.count ?? 0;
}

export async function applyTransition(
  tx: Tx,
  id: string,
  version: number,
  action: PurchaseOrderAction,
  userId: string,
  reason?: string,
) {
  const set =
    action === 'approve'
      ? sql`status = 'approved', approved_by = ${userId}::uuid, approved_at = now()`
      : action === 'cancel'
        ? sql`status = 'cancelled', cancelled_by = ${userId}::uuid, cancelled_at = now(), cancel_reason = ${reason}`
        : sql`status = 'completed', closed_short = true, close_reason = ${reason}, completed_at = now()`;
  return (
    await rowsOf<{ id: string }>(
      tx,
      sql`UPDATE purchase_orders SET ${set}, version = version + 1, updated_at = now()
        WHERE id = ${id}::uuid AND version = ${version} RETURNING id::text AS id`,
    )
  )[0];
}
