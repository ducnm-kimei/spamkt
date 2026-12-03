import type { MinLevel } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { badRequest, type Coverage, rowsOf } from './inventory-access.js';

export type LockedProduct = {
  id: string;
  code: string;
  name: string;
  baseUnit: string;
  status: string;
};
export type SavedLevel = Pick<MinLevel, 'warehouseId' | 'productId' | 'minQuantity' | 'version'>;
const covered = (cov: Coverage) =>
  cov.all ? sql`true` : sql`w.branch_id = ANY(${sql.param(cov.branchIds)}::uuid[])`;
const COLUMNS = sql`m.warehouse_id::text AS "warehouseId", m.product_id::text AS "productId",
  p.code AS "productCode", p.name AS "productName", p.base_unit AS "baseUnit",
  m.min_quantity::text AS "minQuantity", m.version`;
const FROM = sql`FROM stock_min_levels m
  JOIN warehouses w ON w.tenant_id = m.tenant_id AND w.id = m.warehouse_id
  JOIN products p ON p.tenant_id = m.tenant_id AND p.id = m.product_id`;
const oneOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await rowsOf<T>(tx, query))[0];
export async function listLevels(
  tx: Tx,
  cov: Coverage,
  q: { warehouseId?: string | undefined; limit: number; after?: [string, string] },
) {
  if (
    q.after &&
    !(
      await rowsOf(
        tx,
        sql`SELECT 1 FROM warehouses w
        WHERE w.id = ${q.after[0]}::uuid AND ${covered(cov)}`,
      )
    ).length
  )
    throw badRequest();
  return rowsOf<MinLevel>(
    tx,
    sql`SELECT ${COLUMNS} ${FROM}
      WHERE ${covered(cov)}
        ${q.warehouseId ? sql`AND m.warehouse_id = ${q.warehouseId}::uuid` : sql``}
        ${q.after ? sql`AND (m.warehouse_id, m.product_id) > (${q.after[0]}::uuid, ${q.after[1]}::uuid)` : sql``}
      ORDER BY m.warehouse_id, m.product_id LIMIT ${q.limit + 1}`,
  );
}

export async function lockProducts(tx: Tx, productIds: string[]) {
  return rowsOf<LockedProduct>(
    tx,
    sql`SELECT id::text AS id, code, name, base_unit AS "baseUnit", status
      FROM products WHERE id = ANY(${sql.param(productIds)}::uuid[])
      ORDER BY id FOR SHARE`,
  );
}

export async function lockLevel(tx: Tx, warehouseId: string, productId: string) {
  return oneOf<SavedLevel>(
    tx,
    sql`SELECT warehouse_id::text AS "warehouseId", product_id::text AS "productId",
      min_quantity::text AS "minQuantity", version FROM stock_min_levels
      WHERE warehouse_id = ${warehouseId}::uuid AND product_id = ${productId}::uuid FOR UPDATE`,
  );
}

export async function insertLevel(
  tx: Tx,
  warehouseId: string,
  productId: string,
  minQuantity: string,
  updatedBy: string,
) {
  return oneOf<SavedLevel>(
    tx,
    sql`INSERT INTO stock_min_levels
      (tenant_id, warehouse_id, product_id, min_quantity, updated_by)
      VALUES (current_setting('app.tenant_id')::uuid, ${warehouseId}::uuid,
        ${productId}::uuid, ${minQuantity}::numeric, ${updatedBy}::uuid)
      ON CONFLICT (tenant_id, warehouse_id, product_id) DO NOTHING
      RETURNING warehouse_id::text AS "warehouseId", product_id::text AS "productId",
        min_quantity::text AS "minQuantity", version`,
  );
}

export async function updateLevel(
  tx: Tx,
  warehouseId: string,
  productId: string,
  expectedVersion: number,
  minQuantity: string,
  updatedBy: string,
) {
  return oneOf<SavedLevel>(
    tx,
    sql`UPDATE stock_min_levels SET min_quantity = ${minQuantity}::numeric,
      version = version + 1, updated_by = ${updatedBy}::uuid, updated_at = now()
      WHERE warehouse_id = ${warehouseId}::uuid AND product_id = ${productId}::uuid
        AND version = ${expectedVersion}
      RETURNING warehouse_id::text AS "warehouseId", product_id::text AS "productId",
        min_quantity::text AS "minQuantity", version`,
  );
}

export async function deleteLevel(
  tx: Tx,
  warehouseId: string,
  productId: string,
  expectedVersion: number,
) {
  return oneOf<SavedLevel>(
    tx,
    sql`DELETE FROM stock_min_levels WHERE warehouse_id = ${warehouseId}::uuid
      AND product_id = ${productId}::uuid AND version = ${expectedVersion}
      RETURNING warehouse_id::text AS "warehouseId", product_id::text AS "productId",
        min_quantity::text AS "minQuantity", version`,
  );
}
