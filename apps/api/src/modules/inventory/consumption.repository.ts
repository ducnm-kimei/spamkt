// S8-09: options stay within the located appointment's branch and service, under tenant RLS.
import type {
  ConsumptionDeduction,
  ConsumptionExtraMaterials,
  ConsumptionOptions,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { badRequest, rowsOf } from './inventory-access.js';

/** Called only after a scoped appointment lookup, in the same tenant transaction. */
export async function readDeductionStatus(tx: Tx, appointmentId: string) {
  const [row] = await rowsOf<{ status: ConsumptionDeduction['status'] }>(
    tx,
    sql`SELECT CASE
      WHEN NOT coalesce((SELECT auto_deduct_enabled FROM inventory_settings
        WHERE tenant_id = current_setting('app.tenant_id')::uuid), false) THEN 'off'
      WHEN EXISTS (
        SELECT 1 FROM stock_pending_issues i
        WHERE i.appointment_id = ${appointmentId}::uuid
          AND NOT EXISTS (SELECT 1 FROM stock_pending_issue_resolutions r
            WHERE r.tenant_id = i.tenant_id AND r.pending_issue_id = i.id)
      ) THEN 'pending'
      WHEN EXISTS (
        SELECT 1 FROM stock_documents d
        JOIN stock_movements m ON m.tenant_id = d.tenant_id AND m.document_id = d.id
        WHERE d.appointment_id = ${appointmentId}::uuid
          AND d.source IN ('auto_deduct', 'auto_retry')
      ) THEN 'deducted'
      ELSE 'none' END AS status`,
  );
  return row!.status;
}

export async function findBranchWarehouse(tx: Tx, id: string, branchId: string) {
  return (
    await rowsOf<{ id: string }>(
      tx,
      sql`SELECT id::text AS id FROM warehouses
        WHERE id = ${id}::uuid AND branch_id = ${branchId}::uuid`,
    )
  )[0];
}

export async function normProductIds(tx: Tx, serviceId: string) {
  const rows = await rowsOf<{ productId: string }>(
    tx,
    sql`SELECT product_id::text AS "productId" FROM service_material_norms
      WHERE service_id = ${serviceId}::uuid`,
  );
  return rows.map((row) => row.productId);
}

export async function listBranchWarehouses(tx: Tx, branchId: string) {
  return rowsOf<ConsumptionOptions['warehouses'][number]>(
    tx,
    sql`SELECT id::text AS id, name, is_default AS "isDefault" FROM warehouses
      WHERE branch_id = ${branchId}::uuid AND status = 'active' ORDER BY lower(name), id`,
  );
}

export async function listUnitNames(tx: Tx, productIds: string[]) {
  if (!productIds.length) return [];
  return rowsOf<{ productId: string; name: string }>(
    tx,
    sql`SELECT product_id::text AS "productId", name FROM product_units
      WHERE product_id = ANY(${sql.param(productIds)}::uuid[]) ORDER BY lower(name), name`,
  );
}

export async function listLots(tx: Tx, warehouseIds: string[], productIds: string[]) {
  if (!warehouseIds.length || !productIds.length) return [];
  return rowsOf<ConsumptionOptions['lots'][number]>(
    tx,
    sql`SELECT b.warehouse_id::text AS "warehouseId", b.product_id::text AS "productId",
        b.lot_code AS "lotCode", l.expiry_date::text AS "expiryDate"
      FROM stock_balances b LEFT JOIN stock_lots l ON l.tenant_id = b.tenant_id
        AND l.product_id = b.product_id AND l.lot_code = b.lot_code
      WHERE b.warehouse_id = ANY(${sql.param(warehouseIds)}::uuid[])
        AND b.product_id = ANY(${sql.param(productIds)}::uuid[])
        AND b.lot_code <> '' AND b.quantity > 0
      ORDER BY b.warehouse_id, b.product_id, l.expiry_date NULLS LAST, b.lot_code LIMIT 500`,
  );
}

export async function listExtraMaterials(
  tx: Tx,
  q: { q?: string | undefined; limit: number; cursorId?: string },
): Promise<ConsumptionExtraMaterials> {
  if (
    q.cursorId &&
    !(await rowsOf<{ id: string }>(tx, sql`SELECT id FROM products WHERE id = ${q.cursorId}::uuid`))
      .length
  )
    throw badRequest();
  const search = `%${(q.q ?? '').toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
  const rows = await rowsOf<ConsumptionExtraMaterials['items'][number]>(
    tx,
    sql`SELECT p.id::text AS "productId", p.code, p.name, p.base_unit AS "baseUnit"
      FROM products p
      WHERE p.kind = 'consumable' AND p.status = 'active'
        AND (lower(p.name) LIKE ${search} ESCAPE '\\' OR lower(p.code) LIKE ${search} ESCAPE '\\')
        ${q.cursorId ? sql`AND (lower(p.name), p.id) > (SELECT lower(name), id FROM products WHERE id = ${q.cursorId}::uuid)` : sql``}
      ORDER BY lower(p.name), p.id LIMIT ${q.limit + 1}`,
  );
  const items = rows.slice(0, q.limit);
  return {
    items,
    nextCursor:
      rows.length > q.limit ? Buffer.from(items.at(-1)!.productId).toString('base64url') : null,
  };
}
