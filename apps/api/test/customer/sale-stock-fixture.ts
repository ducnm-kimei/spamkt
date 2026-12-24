// S25-03c: warehouses, retail products and lot-level stock for the product-order sale tests.
// Everything goes through withTenant (spa_app under RLS); stock is posted through the real ledger
// writer (`postDocument`), never by writing balances.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import {
  postDocument,
  type LedgerLine,
} from '../../src/modules/inventory/stock-ledger.repository.js';
import { withTenant } from '../../src/platform/db/index.js';

export type SeedLot = {
  lotCode: string;
  quantity: string;
  expiryDate?: string;
  unitCostVnd?: number;
};

export async function seedWarehouse(
  tenantId: string,
  input: { branchId: string | null; name: string; isDefault?: boolean; archived?: boolean },
): Promise<string> {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO warehouses
      (id, tenant_id, branch_id, name, is_default, status, archived_at)
      VALUES (${id}::uuid, ${tenantId}::uuid, ${input.branchId}::uuid, ${input.name},
        ${input.isDefault === true && input.archived !== true}, ${input.archived ? 'archived' : 'active'},
        ${input.archived ? sql`now()` : null})`),
  );
  return id;
}

export async function seedProduct(
  tenantId: string,
  createdBy: string,
  salePrice: number | null = 100_000,
): Promise<string> {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO products
      (id, tenant_id, code, name, kind, base_unit, sale_price_vnd, status, created_by)
      VALUES (${id}::uuid, ${tenantId}::uuid, ${`SP-${id.slice(-12)}`}, ${`Sale ${id.slice(-8)}`},
        'retail', 'cai', ${salePrice}, 'active', ${createdBy}::uuid)`),
  );
  return id;
}

/** Puts lots on the shelf: a receipt per lot with a code (cost and expiry optional), and a
 * stocktake for the `''` lot (a lot without a code and without a cost). */
export async function seedStock(
  tenantId: string,
  userId: string,
  input: { warehouseId: string; productId: string; lots: SeedLot[] },
): Promise<void> {
  const base = { warehouseId: input.warehouseId, productId: input.productId };
  const receipts: LedgerLine[] = input.lots
    .filter((lot) => lot.lotCode !== '')
    .map((lot, index) => ({
      ...base,
      lineNo: index + 1,
      kind: 'receipt' as const,
      enteredUnit: 'cai',
      enteredQuantity: lot.quantity,
      lotCode: lot.lotCode,
      expiryDate: lot.expiryDate ?? null,
      ...(lot.unitCostVnd === undefined ? {} : { unitCostVnd: lot.unitCostVnd }),
    }));
  const counted: LedgerLine[] = input.lots
    .filter((lot) => lot.lotCode === '')
    .map((lot, index) => ({
      ...base,
      lineNo: index + 1,
      kind: 'stocktake' as const,
      enteredQuantity: lot.quantity,
      countedQuantity: lot.quantity,
      lotCode: '',
      expiryDate: null,
    }));
  const document = (kind: 'receipt' | 'stocktake', lines: LedgerLine[]) =>
    withTenant(tenantId, (tx) =>
      postDocument(tx, {
        kind,
        source: 'manual',
        warehouseId: input.warehouseId,
        destWarehouseId: null,
        actorUserId: userId,
        idempotencyKey: null,
        requestHash: null,
        reasonCode: null,
        note: null,
        lines,
      }),
    );
  if (receipts.length > 0) await document('receipt', receipts);
  if (counted.length > 0) await document('stocktake', counted);
}

export type SaleRows = {
  documents: { id: string; kind: string; source: string; customerOrderId: string }[];
  movements: { lotCode: string; quantity: number; kind: string }[];
  items: { productId: string; costTotalVnd: string | null }[];
};

/** What an order left behind: its sale documents, their movements and the item costs. */
export const saleRowsOf = (tenantId: string, orderId: string): Promise<SaleRows> =>
  withTenant(tenantId, async (tx) => {
    const documents = await tx.execute<SaleRows['documents'][number]>(sql`
      SELECT id::text AS id, kind, source, customer_order_id::text AS "customerOrderId"
      FROM stock_documents WHERE customer_order_id = ${orderId}::uuid ORDER BY id`);
    const movements = await tx.execute<SaleRows['movements'][number]>(sql`
      SELECT m.lot_code AS "lotCode", m.quantity::float8 AS quantity, m.kind
      FROM stock_movements m JOIN stock_documents d
        ON d.tenant_id = m.tenant_id AND d.id = m.document_id
      WHERE d.customer_order_id = ${orderId}::uuid ORDER BY m.line_no`);
    const items = await tx.execute<SaleRows['items'][number]>(sql`
      SELECT product_id::text AS "productId", cost_total_vnd::text AS "costTotalVnd"
      FROM customer_order_items WHERE order_id = ${orderId}::uuid AND kind = 'product'
      ORDER BY product_id`);
    return { documents: documents.rows, movements: movements.rows, items: items.rows };
  });

export const balanceOf = (
  tenantId: string,
  warehouseId: string,
  productId: string,
): Promise<number> =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ total: number }>(sql`
      SELECT coalesce(sum(quantity), 0)::float8 AS total FROM stock_balances
      WHERE warehouse_id = ${warehouseId}::uuid AND product_id = ${productId}::uuid`);
    return rows[0]!.total;
  });

/** Counts of everything a refused order must not leave behind (whole tenant). */
export const writeCounts = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      orders: number;
      items: number;
      documents: number;
      movements: number;
    }>(
      sql`SELECT (SELECT count(*)::int FROM customer_orders) AS orders,
        (SELECT count(*)::int FROM customer_order_items) AS items,
        (SELECT count(*)::int FROM stock_documents) AS documents,
        (SELECT count(*)::int FROM stock_movements) AS movements`,
    );
    return rows[0]!;
  });
