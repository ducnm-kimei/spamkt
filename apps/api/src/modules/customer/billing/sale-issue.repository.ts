// S25-03c: plans and posts the `sale_issue` stock document of a product order, inside the order's
// transaction (runs in the caller's withTenant). The plan locks the warehouse row (FOR SHARE) and
// one advisory lock per (warehouse, product) in a fixed order, then allocates lots FEFO and prices
// each line from the lot costs. A short product refuses the whole order; nothing is written here
// before `postSale`.
import {
  allocateFefo,
  saleLineCostVnd,
  STOCK_LINES_MAX,
  type OrderShortageDetails,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { type Coverage, rowsOf } from '../../inventory/inventory-access.js';
import { postDocument, type LedgerLine } from '../../inventory/stock-ledger.repository.js';

const toScaled = (value: string) => {
  const [whole = '0', fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(3, '0').slice(0, 3));
};
const fromScaled = (value: bigint) =>
  `${value / 1000n}.${(value % 1000n).toString().padStart(3, '0')}`;

export type SalePlanLine = { productId: string; quantity: number; baseUnit: string };
export type SalePlan = {
  warehouseId: string;
  lines: { productId: string; costVnd: number | null }[];
  ledgerLines: LedgerLine[];
};
export type PlanSaleResult =
  | ({ ok: true } & SalePlan)
  | {
      ok: false;
      code: 'ORDER_WAREHOUSE_REQUIRED' | 'ORDER_WAREHOUSE_UNAVAILABLE' | 'ORDER_TOO_MANY_LOTS';
    }
  | { ok: false; code: 'ORDER_INSUFFICIENT_STOCK'; shortages: OrderShortageDetails['shortages'] };

async function chooseWarehouse(
  tx: Tx,
  branchId: string,
  warehouseId: string | undefined,
): Promise<{ id: string } | { code: 'ORDER_WAREHOUSE_REQUIRED' | 'ORDER_WAREHOUSE_UNAVAILABLE' }> {
  if (warehouseId !== undefined) {
    const [row] = await rowsOf<{ id: string; branchId: string; status: string }>(
      tx,
      sql`SELECT id::text AS id, branch_id::text AS "branchId", status FROM warehouses
        WHERE id = ${warehouseId}::uuid FOR SHARE`,
    );
    if (!row || row.branchId !== branchId.toLowerCase() || row.status !== 'active')
      return { code: 'ORDER_WAREHOUSE_UNAVAILABLE' };
    return { id: row.id };
  }
  const [row] = await rowsOf<{ id: string }>(
    tx,
    sql`SELECT id::text AS id FROM warehouses
      WHERE branch_id = ${branchId}::uuid AND is_default AND status = 'active' FOR SHARE`,
  );
  return row ? { id: row.id } : { code: 'ORDER_WAREHOUSE_REQUIRED' };
}

export async function planSale(
  tx: Tx,
  input: {
    branchId: string;
    warehouseId?: string;
    lines: SalePlanLine[];
    coverage: Coverage;
  },
): Promise<PlanSaleResult> {
  const chosen = await chooseWarehouse(tx, input.branchId, input.warehouseId);
  if ('code' in chosen) return { ok: false, code: chosen.code };
  const warehouseId = chosen.id;
  const sorted = [...input.lines].sort((a, b) =>
    `${warehouseId}:${a.productId}` < `${warehouseId}:${b.productId}` ? -1 : 1,
  );
  for (const line of sorted)
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id') || ':stock-sale:' || ${warehouseId}::text || ':' || ${line.productId}::text, 0))`,
    );
  const [day] = await rowsOf<{ today: string }>(
    tx,
    sql`SELECT to_char(timezone('Asia/Ho_Chi_Minh', now()), 'YYYY-MM-DD') AS today`,
  );
  const today = day!.today;
  const lots = await rowsOf<{
    productId: string;
    lotCode: string;
    expiryDate: string | null;
    quantity: string;
    unitCostVnd: string | null;
  }>(
    tx,
    sql`SELECT b.product_id::text AS "productId", b.lot_code AS "lotCode",
      l.expiry_date::text AS "expiryDate", b.quantity::text AS quantity,
      l.unit_cost_vnd::text AS "unitCostVnd"
    FROM stock_balances b LEFT JOIN stock_lots l ON l.tenant_id = b.tenant_id
      AND l.product_id = b.product_id AND l.lot_code = b.lot_code
    WHERE b.warehouse_id = ${warehouseId}::uuid
      AND b.product_id = ANY(${sql.param(sorted.map((line) => line.productId))}::uuid[])
      AND b.quantity > 0`,
  );
  const allocations = sorted.map((line) => {
    const own = lots.filter((lot) => lot.productId === line.productId);
    return { line, own, ...allocateFefo(String(line.quantity), own, today) };
  });
  const short = allocations.filter((allocation) => allocation.shortage !== null);
  if (short.length > 0) {
    const shortages: OrderShortageDetails['shortages'] = [];
    for (const allocation of short) {
      const { line } = allocation;
      const others = await rowsOf<{
        warehouseId: string;
        name: string;
        branchId: string;
        available: string;
      }>(
        tx,
        sql`SELECT w.id::text AS "warehouseId", w.name, w.branch_id::text AS "branchId",
          sum(b.quantity)::text AS available
        FROM warehouses w
        JOIN stock_balances b ON b.tenant_id = w.tenant_id AND b.warehouse_id = w.id
          AND b.product_id = ${line.productId}::uuid AND b.quantity > 0
        LEFT JOIN stock_lots l ON l.tenant_id = b.tenant_id AND l.product_id = b.product_id
          AND l.lot_code = b.lot_code
        WHERE w.status = 'active' AND w.id <> ${warehouseId}::uuid
          AND (l.expiry_date IS NULL OR l.expiry_date >= ${today}::date)
          AND ${input.coverage.all ? sql`true` : sql`w.branch_id = ANY(${sql.param(input.coverage.branchIds)}::uuid[])`}
        GROUP BY w.id, w.name, w.branch_id
        HAVING sum(b.quantity) >= ${String(line.quantity)}::numeric
        ORDER BY w.name, w.id LIMIT 20`,
      );
      shortages.push({
        productId: line.productId,
        requested: line.quantity,
        available: fromScaled(toScaled(String(line.quantity)) - toScaled(allocation.shortage!)),
        otherWarehouses: others,
      });
    }
    return { ok: false, code: 'ORDER_INSUFFICIENT_STOCK', shortages };
  }
  if (allocations.reduce((sum, allocation) => sum + allocation.lines.length, 0) > STOCK_LINES_MAX)
    return { ok: false, code: 'ORDER_TOO_MANY_LOTS' };
  const ledgerLines: LedgerLine[] = [];
  const costs: SalePlan['lines'] = [];
  for (const allocation of allocations) {
    const costByLot = new Map(allocation.own.map((lot) => [lot.lotCode, lot.unitCostVnd]));
    costs.push({
      productId: allocation.line.productId,
      costVnd: saleLineCostVnd(allocation.lines, costByLot),
    });
    for (const lot of allocation.lines)
      ledgerLines.push({
        lineNo: ledgerLines.length + 1,
        kind: 'sale_issue',
        warehouseId,
        productId: allocation.line.productId,
        enteredUnit: allocation.line.baseUnit,
        enteredQuantity: lot.quantity,
        lotCode: lot.lotCode,
        expiryDate: null,
      });
  }
  return { ok: true, warehouseId, lines: costs, ledgerLines };
}

/** Posts the planned `sale_issue` document linked to the order; returns the document id. */
export async function postSale(
  tx: Tx,
  input: { orderId: string; actorUserId: string; plan: SalePlan },
): Promise<string> {
  return postDocument(tx, {
    kind: 'sale_issue',
    source: 'manual',
    warehouseId: input.plan.warehouseId,
    destWarehouseId: null,
    customerOrderId: input.orderId,
    actorUserId: input.actorUserId,
    idempotencyKey: null,
    requestHash: null,
    reasonCode: null,
    note: null,
    lines: input.plan.ledgerLines,
  });
}
