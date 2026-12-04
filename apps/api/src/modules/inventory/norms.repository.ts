// S8-07c; migration 0080 grants. All SQL runs in inventoryTx under forced tenant RLS.
import type { NormSet } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { isUuid, rowsOf } from './inventory-access.js';

type SetRow = { version: number };
type ProductRow = { id: string; kind: 'retail' | 'consumable'; status: 'active' | 'archived' };
type NormLine = NormSet['lines'][number];
type StoredLine = Pick<NormLine, 'productId' | 'quantity'>;

export async function listServices(
  tx: Tx,
  query: { q?: string | undefined; cursor?: string | undefined; limit: number },
) {
  const rows = await rowsOf<{ id: string; name: string; status: 'active' | 'archived' }>(
    tx,
    sql`SELECT id::text AS id, name, status FROM services
      WHERE (${query.q ?? ''} = '' OR strpos(lower(name), lower(${query.q ?? ''})) > 0)
        AND (${query.cursor ?? null}::uuid IS NULL OR id > ${query.cursor ?? null}::uuid)
      ORDER BY id LIMIT ${query.limit + 1}`,
  );
  const items = rows.slice(0, query.limit);
  return { items, nextCursor: rows.length > query.limit ? items.at(-1)!.id : null };
}

/** undefined: malformed, missing or another tenant's service (RLS). */
export async function findService(tx: Tx, id: string): Promise<string | undefined> {
  if (!isUuid(id)) return undefined;
  const canonicalId = id.toLowerCase();
  const rows = await rowsOf<{ present: number }>(
    tx,
    sql`SELECT 1 AS present FROM services WHERE id = ${canonicalId}::uuid`,
  );
  return rows.length ? canonicalId : undefined;
}

export async function lockNormSet(tx: Tx, serviceId: string): Promise<SetRow | undefined> {
  return (
    await rowsOf<SetRow>(
      tx,
      sql`SELECT version FROM service_material_norm_sets
        WHERE service_id = ${serviceId}::uuid FOR UPDATE`,
    )
  )[0];
}

export async function lockProducts(tx: Tx, productIds: string[]): Promise<ProductRow[]> {
  if (!productIds.length) return [];
  return rowsOf<ProductRow>(
    tx,
    sql`SELECT id::text AS id, kind, status FROM products
      WHERE id = ANY(${sql.param(productIds)}::uuid[]) ORDER BY id FOR SHARE`,
  );
}

async function storedLines(tx: Tx, serviceId: string): Promise<StoredLine[]> {
  return rowsOf<StoredLine>(
    tx,
    sql`SELECT product_id::text AS "productId", quantity::text AS quantity
      FROM service_material_norms WHERE service_id = ${serviceId}::uuid`,
  );
}

export async function readNormSet(tx: Tx, serviceId: string): Promise<NormSet> {
  const rows = await rowsOf<{
    version: number;
    productId: string | null;
    productCode: string | null;
    productName: string | null;
    baseUnit: string | null;
    productStatus: 'active' | 'archived' | null;
    quantity: string | null;
  }>(
    tx,
    sql`SELECT coalesce(norm_set.version, 0)::int AS version, p.id::text AS "productId",
        p.code AS "productCode", p.name AS "productName", p.base_unit AS "baseUnit",
        p.status AS "productStatus", n.quantity::text AS quantity
      FROM (SELECT ${serviceId}::uuid AS service_id) target
      LEFT JOIN service_material_norm_sets norm_set ON norm_set.service_id = target.service_id
      LEFT JOIN service_material_norms n ON n.service_id = target.service_id
      LEFT JOIN products p ON p.id = n.product_id AND p.tenant_id = n.tenant_id
      ORDER BY lower(p.code), p.id`,
  );
  const first = rows[0];
  const lines: NormLine[] = rows.flatMap((row) =>
    row.productId === null
      ? []
      : [
          {
            productId: row.productId,
            productCode: row.productCode!,
            productName: row.productName!,
            baseUnit: row.baseUnit!,
            productStatus: row.productStatus!,
            quantity: row.quantity!,
          },
        ],
  );
  return { serviceId, version: first?.version ?? 0, lines };
}

export async function writeNormSet(
  tx: Tx,
  serviceId: string,
  userId: string,
  currentVersion: number | undefined,
  lines: { productId: string; quantity: string }[],
): Promise<number | undefined> {
  let version: number | undefined;
  if (currentVersion === undefined) {
    const rows = await rowsOf<SetRow>(
      tx,
      sql`INSERT INTO service_material_norm_sets (tenant_id, service_id, updated_by)
        VALUES (current_setting('app.tenant_id')::uuid, ${serviceId}::uuid, ${userId}::uuid)
        ON CONFLICT DO NOTHING RETURNING version`,
    );
    version = rows[0]?.version;
  } else {
    const rows = await rowsOf<SetRow>(
      tx,
      sql`UPDATE service_material_norm_sets
        SET version = version + 1, updated_by = ${userId}::uuid, updated_at = now()
        WHERE service_id = ${serviceId}::uuid AND version = ${currentVersion}
        RETURNING version`,
    );
    version = rows[0]?.version;
  }
  if (version === undefined) return undefined;

  await tx.execute(sql`DELETE FROM service_material_norms WHERE service_id = ${serviceId}::uuid`);
  for (const line of lines)
    await tx.execute(sql`INSERT INTO service_material_norms (id, tenant_id, service_id, product_id, quantity)
      VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid,
        ${serviceId}::uuid, ${line.productId}::uuid, ${line.quantity}::numeric)`);
  return version;
}

export async function sameNormLines(
  tx: Tx,
  serviceId: string,
  lines: { productId: string; quantity: string }[],
): Promise<boolean> {
  const current = await storedLines(tx, serviceId);
  if (current.length !== lines.length) return false;
  const quantityKey = (quantity: string) => {
    const [whole, fraction = ''] = quantity.split('.');
    return BigInt(whole! + fraction.padEnd(3, '0')).toString();
  };
  const currentByProduct = new Map<string, string>(
    current.map((line): [string, string] => [
      line.productId.toLowerCase(),
      quantityKey(line.quantity),
    ]),
  );
  return lines.every(
    (line) => currentByProduct.get(line.productId.toLowerCase()) === quantityKey(line.quantity),
  );
}
