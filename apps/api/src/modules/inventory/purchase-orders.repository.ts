// S8-11a; migration 0084. Warehouse coverage supplements forced tenant RLS.
import type { PurchaseOrder, PurchaseOrderSummary } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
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
