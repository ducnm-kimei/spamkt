// S8-07a; migration 0079 grants. All SQL runs in inventoryTx under forced tenant RLS.
import type { Product } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { badRequest, isUuid, rowsOf } from './inventory-access.js';

type Row = Omit<Product, 'units' | 'imageUrl' | 'hasImage'> & { imageKey: string | null };
/** A product row with its units; the image key stays inside the API (DTOs carry a signed URL). */
export type ProductRow = Row & { units: Product['units'] };
type Unit = { name: string; factor: string };
export type Editable = Pick<Product, 'name' | 'category' | 'baseUnit'> & {
  salePriceVnd: number | null;
};
const COLUMNS = sql`p.id::text AS id, p.code, p.name, p.category, p.kind,
  p.base_unit AS "baseUnit", p.sale_price_vnd::int AS "salePriceVnd", p.status, p.version,
  p.image_key AS "imageKey",
  to_char(p.archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "archivedAt",
  to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"`;
async function withUnits(tx: Tx, rows: Row[]): Promise<ProductRow[]> {
  if (!rows.length) return [];
  const units = await rowsOf<Product['units'][number] & { productId: string }>(
    tx,
    sql`
    SELECT id::text, product_id::text AS "productId", name, factor::text FROM product_units
    WHERE product_id = ANY(${sql.param(rows.map((r) => r.id))}::uuid[]) ORDER BY lower(name), id`,
  );
  const byProduct = new Map<string, Product['units']>();
  for (const { productId, ...unit } of units) {
    const group = byProduct.get(productId) ?? [];
    group.push(unit);
    byProduct.set(productId, group);
  }
  return rows.map((r) => ({ ...r, units: byProduct.get(r.id) ?? [] }));
}
export async function listProducts(
  tx: Tx,
  q: {
    status: string;
    kind?: string | undefined;
    q?: string | undefined;
    limit: number;
    cursorId?: string;
  },
) {
  if (
    q.cursorId &&
    !(await rowsOf<{ id: string }>(tx, sql`SELECT id FROM products WHERE id = ${q.cursorId}::uuid`))
      .length
  )
    throw badRequest();
  const search = `%${(q.q ?? '').toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
  const rows = await rowsOf<Row>(
    tx,
    sql`SELECT ${COLUMNS} FROM products p
    WHERE (${q.status} = 'all' OR p.status = ${q.status})
      AND (${q.kind ?? null}::text IS NULL OR p.kind = ${q.kind ?? null})
      AND (lower(p.name) LIKE ${search} ESCAPE '\\' OR lower(p.code) LIKE ${search} ESCAPE '\\')
      ${q.cursorId ? sql`AND (lower(p.name), p.id) > (SELECT lower(name), id FROM products WHERE id = ${q.cursorId}::uuid)` : sql``}
    ORDER BY lower(p.name), p.id LIMIT ${q.limit + 1}`,
  );
  return withUnits(tx, rows);
}
export async function findProduct(tx: Tx, id: string, lock = false) {
  if (!isUuid(id)) return undefined;
  const rows = await rowsOf<Row>(
    tx,
    sql`SELECT ${COLUMNS} FROM products p WHERE p.id = ${id}::uuid ${lock ? sql`FOR UPDATE` : sql``}`,
  );
  return (await withUnits(tx, rows))[0];
}
export async function replaceUnits(tx: Tx, id: string, units: Unit[]) {
  await tx.execute(sql`DELETE FROM product_units WHERE product_id = ${id}::uuid`);
  if (units.length)
    await tx.execute(
      sql`INSERT INTO product_units (id, tenant_id, product_id, name, factor) VALUES ${sql.join(
        units.map(
          (u) =>
            sql`(${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${id}::uuid, ${u.name}, ${u.factor}::numeric)`,
        ),
        sql`, `,
      )}`,
    );
}
export async function insertProduct(
  tx: Tx,
  userId: string,
  f: Editable & Pick<Product, 'code' | 'kind'> & { units: Unit[] },
) {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, category, kind, base_unit, sale_price_vnd, created_by)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${f.code}, ${f.name}, ${f.category}, ${f.kind}, ${f.baseUnit}, ${f.salePriceVnd}, ${userId}::uuid)`);
  await replaceUnits(tx, id, f.units);
  return (await findProduct(tx, id))!;
}
export async function updateProduct(
  tx: Tx,
  id: string,
  version: number,
  f: Editable | { status: Product['status'] },
) {
  const changes =
    'status' in f
      ? sql`status = ${f.status}, archived_at = CASE WHEN ${f.status} = 'archived' THEN now() ELSE NULL END`
      : sql`name = ${f.name}, category = ${f.category}, base_unit = ${f.baseUnit}, sale_price_vnd = ${f.salePriceVnd}`;
  return (
    (
      await rowsOf<{ id: string }>(
        tx,
        sql`UPDATE products SET ${changes}, version = version + 1, updated_at = now()
    WHERE id = ${id}::uuid AND version = ${version} RETURNING id`,
      )
    ).length > 0
  );
}
/** Sets or clears the image key under the caller's row lock; false when the version moved. */
export async function setImageKey(
  tx: Tx,
  id: string,
  version: number,
  key: string | null,
): Promise<boolean> {
  return (
    (
      await rowsOf<{ id: string }>(
        tx,
        sql`UPDATE products SET image_key = ${key}, version = version + 1, updated_at = now()
    WHERE id = ${id}::uuid AND version = ${version} RETURNING id`,
      )
    ).length > 0
  );
}
