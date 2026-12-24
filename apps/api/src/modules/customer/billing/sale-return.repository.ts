// S33-03b (V11): puts returned products back on the shelf as one `sale_return` stock document, into
// the warehouse and the very lots the order's `sale_issue` document took them from.
//
// Runs in the caller's withTenant transaction. The caller already holds the customer's billing lock and
// the `customer_orders ... FOR UPDATE` row lock (lock order: order-return.repository.ts), and has checked
// the quantities against the order lines. The goods go back to their own lots, so the lot cost, and with
// it the cost of goods, stays as it was. Goods that are thrown away (`handling = 'discard'`) have no
// stock document and must not be passed in.
import { allocateSaleReturn } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { rowsOf } from '../../inventory/inventory-access.js';
import { type LedgerLine, postDocument } from '../../inventory/stock-ledger.repository.js';

const TENANT = sql`current_setting('app.tenant_id')::uuid`;

export type SaleReturnDocument = { documentId: string; warehouseId: string; lineCount: number };

type SoldLot = {
  warehouseId: string;
  productId: string;
  lotCode: string;
  enteredUnit: string;
  /** Sold minus already returned, in base units. */
  quantity: string;
};

/** The lots the order's sale took, in the sale document's line order, with what each can take back. */
const readSoldLots = (tx: Tx, orderId: string) =>
  rowsOf<SoldLot>(
    tx,
    sql`SELECT m.warehouse_id::text AS "warehouseId", m.product_id::text AS "productId",
        m.lot_code AS "lotCode", m.entered_unit AS "enteredUnit",
        (-m.quantity - (SELECT coalesce(sum(r.quantity), 0)
          FROM stock_documents rd
          JOIN stock_movements r ON r.tenant_id = rd.tenant_id AND r.document_id = rd.id
          WHERE rd.tenant_id = ${TENANT} AND rd.kind = 'sale_return'
            AND rd.customer_order_id = d.customer_order_id AND r.kind = 'sale_return'
            AND r.warehouse_id = m.warehouse_id AND r.product_id = m.product_id
            AND r.lot_code = m.lot_code))::text AS quantity
      FROM stock_documents d
      JOIN stock_movements m ON m.tenant_id = d.tenant_id AND m.document_id = d.id
      WHERE d.tenant_id = ${TENANT} AND d.kind = 'sale_issue'
        AND d.customer_order_id = ${orderId}::uuid AND m.kind = 'sale_issue'
      ORDER BY m.line_no`,
  );

/**
 * Posts the return of `lines` (base units per product; lines of one product are added up). Asking for
 * more than the sold lots can take back is a caller bug and throws, which rolls the transaction back.
 * The 422s of the ledger (WAREHOUSE_ARCHIVED, PRODUCT_ARCHIVED) pass through.
 */
export async function postSaleReturn(
  tx: Tx,
  input: {
    orderId: string;
    actorUserId: string;
    lines: readonly { productId: string; quantity: number }[];
  },
): Promise<SaleReturnDocument> {
  if (input.lines.length === 0) throw new RangeError('sale return needs at least one line');
  const wanted = new Map<string, number>();
  for (const line of input.lines) {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1)
      throw new RangeError(`sale return quantity is not valid: ${line.quantity}`);
    const productId = line.productId.toLowerCase();
    wanted.set(productId, (wanted.get(productId) ?? 0) + line.quantity);
  }

  const sold = await readSoldLots(tx, input.orderId);
  // One order has one sale document, and a sale takes everything from one warehouse.
  const warehouseId = sold[0]?.warehouseId;
  if (warehouseId === undefined) throw new Error('sale document missing');

  const ledgerLines: LedgerLine[] = [];
  for (const [productId, quantity] of wanted) {
    const lots = sold.filter((lot) => lot.productId === productId);
    const { lines, shortage } = allocateSaleReturn(String(quantity), lots);
    if (shortage !== null) throw new Error('sale return exceeds the sold lots');
    for (const line of lines)
      ledgerLines.push({
        lineNo: ledgerLines.length + 1,
        kind: 'sale_return',
        warehouseId,
        productId,
        enteredUnit: lots.find((lot) => lot.lotCode === line.lotCode)!.enteredUnit,
        enteredQuantity: line.quantity,
        lotCode: line.lotCode,
        expiryDate: null,
      });
  }

  const documentId = await postDocument(tx, {
    kind: 'sale_return',
    source: 'manual',
    warehouseId,
    destWarehouseId: null,
    customerOrderId: input.orderId,
    actorUserId: input.actorUserId,
    idempotencyKey: null,
    requestHash: null,
    reasonCode: 'customer_return',
    note: null,
    lines: ledgerLines,
  });
  return { documentId, warehouseId, lineCount: ledgerLines.length };
}
