// S8-08c: warehouse coverage is applied in SQL in addition to tenant RLS.
import type { StockBalance, StockDocumentSummary, StockMovementRow } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { badRequest, type Coverage, rowsOf } from './inventory-access.js';

type Filters = { warehouseId?: string | undefined; productId?: string | undefined };
type Page = Filters & {
  limit: number;
  cursorId?: string;
  kind?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
};
type MovementQuery = Page & { costCov: Coverage | null };
const warehouseIds = (cov: Coverage) =>
  sql`SELECT w.id FROM warehouses w WHERE ${
    cov.all ? sql`true` : sql`w.branch_id = ANY(${sql.param(cov.branchIds)}::uuid[])`
  }`;
const documentJoin = sql`LEFT JOIN stock_documents o ON o.id = d.reverses_document_id AND o.tenant_id = d.tenant_id`;
const visible = (cov: Coverage) => sql`(d.warehouse_id IN (${warehouseIds(cov)})
  OR d.dest_warehouse_id IN (${warehouseIds(cov)})
  OR (d.kind = 'reversal' AND o.dest_warehouse_id IN (${warehouseIds(cov)})))`;
const balanceKey = (a: [string, string, string]) => sql`(${a[0]}::uuid, ${a[1]}::uuid, ${a[2]})`;
const costAllowed = (cov: Coverage) =>
  cov.all ? sql`true` : sql`w.branch_id = ANY(${sql.param(cov.branchIds)}::uuid[])`;
const costSelect = (cov: Coverage | null) =>
  cov === null
    ? sql``
    : sql` l.unit_cost_vnd::int AS "unitCostVnd", CASE WHEN ${costAllowed(cov)} THEN true ELSE false END AS "__costAllowed",`;
const redactCost = <T extends object>(rows: T[], costCov: Coverage | null): T[] =>
  rows.map((row) => {
    const record = row as unknown as Record<string, unknown>;
    const allowed = record.__costAllowed === true;
    delete record.__costAllowed;
    if (costCov !== null && !allowed) delete record.unitCostVnd;
    return row;
  });

export async function listBalances(
  tx: Tx,
  cov: Coverage,
  q: Filters & {
    lotCode?: string | undefined;
    q?: string | undefined;
    limit: number;
    after?: [string, string, string];
    costCov: Coverage | null;
  },
) {
  if (
    q.after &&
    !(
      await rowsOf(
        tx,
        sql`SELECT 1 FROM warehouses w
    WHERE w.id = ${q.after[0]}::uuid AND w.id IN (${warehouseIds(cov)})`,
      )
    ).length
  )
    throw badRequest();
  const term = q.q?.trim();
  const like = term ? '%' + term.replace(/[\\%_]/g, (c) => '\\' + c) + '%' : null;
  const rows = await rowsOf<StockBalance>(
    tx,
    sql`SELECT b.warehouse_id::text AS "warehouseId",
    b.product_id::text AS "productId", p.code AS "productCode", p.name AS "productName",
    p.base_unit AS "baseUnit", NULLIF(b.lot_code, '') AS "lotCode", l.expiry_date::text AS "expiryDate",
    l.supplier_lot_code AS "supplierLotCode",${costSelect(q.costCov)}
    b.quantity::text AS quantity,
    to_char(b.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"
    FROM stock_balances b JOIN products p ON p.id = b.product_id AND p.tenant_id = b.tenant_id
    LEFT JOIN stock_lots l ON l.product_id = b.product_id AND l.lot_code = b.lot_code AND l.tenant_id = b.tenant_id
    ${q.costCov === null ? sql`` : sql`LEFT JOIN warehouses w ON w.id = b.warehouse_id AND w.tenant_id = b.tenant_id`}
    WHERE b.quantity > 0 AND b.warehouse_id IN (${warehouseIds(cov)})
      ${q.warehouseId ? sql`AND b.warehouse_id = ${q.warehouseId}::uuid` : sql``}
      ${q.productId ? sql`AND b.product_id = ${q.productId}::uuid` : sql``}
      ${q.lotCode !== undefined ? sql`AND b.lot_code = ${q.lotCode}` : sql``}
      ${like ? sql`AND (p.code ILIKE ${like} OR p.name ILIKE ${like})` : sql``}
      ${q.after ? sql`AND (b.warehouse_id, b.product_id, b.lot_code) > ${balanceKey(q.after)}` : sql``}
    ORDER BY b.warehouse_id, b.product_id, b.lot_code LIMIT ${q.limit + 1}`,
  );
  return redactCost(rows, q.costCov);
}

export async function listMovements(tx: Tx, cov: Coverage, q: MovementQuery) {
  if (
    q.cursorId &&
    !(
      await rowsOf(
        tx,
        sql`SELECT 1 FROM stock_movements m
    WHERE m.id = ${q.cursorId}::uuid AND m.warehouse_id IN (${warehouseIds(cov)})`,
      )
    ).length
  )
    throw badRequest();
  // Keep the bounded ledger rows: rejoining their ids can introduce another full ledger scan.
  // Each covered warehouse uses its timestamp index before the global merge and metadata join.
  const rows = await rowsOf<StockMovementRow>(
    tx,
    sql`WITH movement_page AS MATERIALIZED (
      SELECT recent.* FROM (${warehouseIds(cov)}) w
      CROSS JOIN LATERAL (
        SELECT m.* FROM stock_movements m WHERE m.warehouse_id = w.id
          ${q.productId ? sql`AND m.product_id = ${q.productId}::uuid` : sql``}
          ${q.kind ? sql`AND m.kind = ${q.kind}` : sql``}
          ${q.from ? sql`AND m.created_at >= ${q.from}::timestamptz` : sql``}
          ${q.to ? sql`AND m.created_at < ${q.to}::timestamptz` : sql``}
          ${q.cursorId ? sql`AND (m.created_at, m.id) < (SELECT created_at, id FROM stock_movements WHERE id = ${q.cursorId}::uuid)` : sql``}
        ORDER BY m.created_at DESC, m.id DESC LIMIT ${q.limit + 1}
      ) recent
      ${q.warehouseId ? sql`WHERE w.id = ${q.warehouseId}::uuid` : sql``}
      ORDER BY recent.created_at DESC, recent.id DESC LIMIT ${q.limit + 1}
    )
    SELECT m.id::text AS id, m.line_no AS "lineNo", m.kind,
    m.warehouse_id::text AS "warehouseId", m.product_id::text AS "productId", m.quantity::text AS quantity,
    m.counted_quantity::text AS "countedQuantity", NULLIF(m.lot_code, '') AS "lotCode",
    m.expiry_date::text AS "expiryDate", m.entered_unit AS "enteredUnit",
    m.entered_quantity::text AS "enteredQuantity", m.unit_factor::text AS "unitFactor",
    m.reverses_movement_id::text AS "reversesMovementId",
    l.supplier_lot_code AS "supplierLotCode",${costSelect(q.costCov)}
    d.id::text AS "documentId", d.code AS "documentCode",
    d.source, d.appointment_id::text AS "appointmentId", m.created_by::text AS "createdBy",
    to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
    FROM movement_page m
    JOIN stock_documents d ON d.id = m.document_id AND d.tenant_id = m.tenant_id
    LEFT JOIN stock_lots l ON l.tenant_id = m.tenant_id AND l.product_id = m.product_id
      AND l.lot_code = m.lot_code
    ${q.costCov === null ? sql`` : sql`LEFT JOIN warehouses w ON w.id = m.warehouse_id AND w.tenant_id = m.tenant_id`}
    ORDER BY m.created_at DESC, m.id DESC`,
  );
  return redactCost(rows, q.costCov);
}

export async function documentVisible(tx: Tx, cov: Coverage, id: string) {
  return (
    (
      await rowsOf(
        tx,
        sql`SELECT 1 FROM stock_documents d ${documentJoin}
    WHERE d.id = ${id}::uuid AND ${visible(cov)}`,
      )
    ).length > 0
  );
}
export async function listDocuments(tx: Tx, cov: Coverage, q: Page) {
  if (q.cursorId && !(await documentVisible(tx, cov, q.cursorId))) throw badRequest();
  return rowsOf<StockDocumentSummary>(
    tx,
    sql`SELECT d.id::text AS id, d.code, d.kind, d.source,
    d.warehouse_id::text AS "warehouseId", d.dest_warehouse_id::text AS "destWarehouseId",
    d.appointment_id::text AS "appointmentId", d.reverses_document_id::text AS "reversesDocumentId",
    d.reason_code AS "reasonCode", d.note, d.created_by::text AS "createdBy",
    to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
    (SELECT count(DISTINCT m.line_no)::int FROM stock_movements m WHERE m.document_id = d.id AND m.tenant_id = d.tenant_id) AS "lineCount"
    FROM stock_documents d ${documentJoin} WHERE ${visible(cov)}
      ${q.warehouseId ? sql`AND (d.warehouse_id = ${q.warehouseId}::uuid OR d.dest_warehouse_id = ${q.warehouseId}::uuid OR (d.kind = 'reversal' AND o.dest_warehouse_id = ${q.warehouseId}::uuid))` : sql``}
      ${q.kind ? sql`AND d.kind = ${q.kind}` : sql``}
      ${q.from ? sql`AND d.created_at >= ${q.from}::timestamptz` : sql``}
      ${q.to ? sql`AND d.created_at < ${q.to}::timestamptz` : sql``}
      ${q.cursorId ? sql`AND (d.created_at, d.id) < (SELECT created_at, id FROM stock_documents WHERE id = ${q.cursorId}::uuid)` : sql``}
    ORDER BY d.created_at DESC, d.id DESC LIMIT ${q.limit + 1}`,
  );
}
