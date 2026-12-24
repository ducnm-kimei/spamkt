// S25-04c; erd.md decision 95. SQL of the product import with opening stock. All of it runs in
// inventoryTx under forced tenant RLS (the tenant comes from `app.tenant_id`, never a parameter).
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';
import { rowsOf } from '../inventory-access.js';
import { type ExistingProduct, productKey } from './product-import-rows.js';

const CHUNK = 500;

/** Products of the tenant (active and archived) by lower-cased code; `lock` takes them FOR UPDATE. */
export async function findProductsByKeys(
  tx: Tx,
  keys: readonly string[],
  lock: boolean,
): Promise<Map<string, ExistingProduct>> {
  const found = new Map<string, ExistingProduct>();
  if (keys.length === 0) return found;
  const rows = await rowsOf<ExistingProduct>(
    tx,
    sql`SELECT id::text, code, name, category, kind, base_unit AS "baseUnit",
      sale_price_vnd::int AS "salePriceVnd", status, version
    FROM products WHERE lower(code) = ANY(${sql.param([...keys])}::text[]) ORDER BY id
    ${lock ? sql`FOR UPDATE` : sql``}`,
  );
  for (const row of rows) found.set(productKey(row.code), row);
  return found;
}

/** Active warehouses; `lock` takes them FOR SHARE (none archived before the commit). */
export function listActiveWarehouses(tx: Tx, lock: boolean) {
  return rowsOf<{ id: string; name: string; branchId: string | null }>(
    tx,
    sql`SELECT id::text, name, branch_id::text AS "branchId" FROM warehouses
    WHERE status = 'active' ORDER BY id ${lock ? sql`FOR SHARE` : sql``}`,
  );
}

/** The warehouses (of `ids`) that already hold an opening-stock receipt. */
export async function openingWarehouseIds(tx: Tx, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await rowsOf<{ id: string }>(
    tx,
    sql`SELECT DISTINCT warehouse_id::text AS id FROM stock_documents
    WHERE kind = 'receipt' AND reason_code = 'opening_stock'
      AND warehouse_id = ANY(${sql.param([...ids])}::uuid[])`,
  );
  return rows.map((row) => row.id);
}

export type NewProductRow = {
  code: string;
  name: string;
  category: string | null;
  kind: 'retail' | 'consumable';
  baseUnit: string;
  salePriceVnd: number | null;
};

/** Multi-row insert (chunks of 500); returns productKey(code) -> new id. */
export async function insertProductsBulk(
  tx: Tx,
  userId: string,
  rows: readonly NewProductRow[],
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (let at = 0; at < rows.length; at += CHUNK) {
    const values = rows
      .slice(at, at + CHUNK)
      .map(
        (r) =>
          sql`(${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${r.code}, ${r.name}, ${r.category}, ${r.kind}, ${r.baseUnit}, ${r.salePriceVnd}, ${userId}::uuid)`,
      );
    const inserted = await rowsOf<{ id: string; code: string }>(
      tx,
      sql`INSERT INTO products (id, tenant_id, code, name, category, kind, base_unit, sale_price_vnd, created_by)
      VALUES ${sql.join(values, sql`, `)} RETURNING id::text, code`,
    );
    for (const row of inserted) ids.set(productKey(row.code), row.id);
  }
  return ids;
}
