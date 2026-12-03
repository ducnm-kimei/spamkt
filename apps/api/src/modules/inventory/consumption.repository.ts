// S8-09: options stay within the located appointment's branch and service, under tenant RLS.
import type { ConsumptionOptions } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { rowsOf } from './inventory-access.js';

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
