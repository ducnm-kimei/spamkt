// S33-02b (V11): the pure rules of one order return: which order lines may come back, how many, and
// the canonical hash of the request. No DB. A business refusal is { ok: false, code }; input the
// request schema should have stopped throws RangeError (a caller bug).
import { createHash } from 'node:crypto';
import * as shared from '@spamkt/shared';

export interface OrderReturnLineInput {
  orderItemId: string;
  quantity: number;
  /** Total exchange value of this line, not per unit. */
  valueVnd: number;
  handling: shared.CustomerReturnHandling | null;
}

export interface ReturnableItem {
  id: string;
  kind: (typeof shared.CUSTOMER_ORDER_ITEM_KINDS)[number];
  productId: string | null;
  quantity: number;
  costTotalVnd: number | null;
  returnedQuantity: number;
}

export interface PlannedReturnLine extends OrderReturnLineInput {
  /** 1-based, input order. */
  lineNo: number;
  kind: 'product' | 'service';
  grantSource: 'product_return' | 'service_return';
  productId: string | null;
  costTotalVnd: number | null;
  boughtQuantity: number;
  /** Returned by earlier returns, without this request. */
  returnedBefore: number;
}

/** In the order they are checked, each over the whole request. */
export type OrderReturnRefusal =
  | 'RETURN_ITEM_NOT_FOUND'
  | 'RETURN_ITEM_NOT_RETURNABLE'
  | 'RETURN_HANDLING_INVALID'
  | 'RETURN_QUANTITY_EXCEEDED';

function requireValidLines(lines: readonly OrderReturnLineInput[]): void {
  if (lines.length === 0) throw new RangeError('a return needs at least one line');
  for (const { quantity, valueVnd } of lines) {
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > shared.ORDER_ITEM_QUANTITY_MAX)
      throw new RangeError(`return quantity is not valid: ${quantity}`);
    if (!Number.isInteger(valueVnd) || valueVnd < 0 || valueVnd > shared.MAX_UNIT_PRICE_VND)
      throw new RangeError(`return value is not valid: ${valueVnd}`);
  }
}

/** Plans the return of `lines` against the order's items; one order line may appear more than once
 * (part restocked, part discarded) and its quantities add up. */
export function planOrderReturn(
  items: readonly ReturnableItem[],
  lines: readonly OrderReturnLineInput[],
): { ok: true; lines: PlannedReturnLine[] } | { ok: false; code: OrderReturnRefusal } {
  requireValidLines(lines);
  const itemOf = new Map(items.map((item) => [item.id.toLowerCase(), item]));

  const found: { line: OrderReturnLineInput; item: ReturnableItem }[] = [];
  for (const line of lines) {
    const item = itemOf.get(line.orderItemId.toLowerCase());
    if (item === undefined) return { ok: false, code: 'RETURN_ITEM_NOT_FOUND' };
    found.push({ line, item });
  }

  const planned: PlannedReturnLine[] = [];
  for (const { line, item } of found) {
    const { kind } = item;
    if (kind !== 'product' && kind !== 'service')
      return { ok: false, code: 'RETURN_ITEM_NOT_RETURNABLE' };
    planned.push({
      orderItemId: item.id.toLowerCase(),
      quantity: line.quantity,
      valueVnd: line.valueVnd,
      handling: line.handling,
      lineNo: planned.length + 1,
      kind,
      grantSource: kind === 'product' ? 'product_return' : 'service_return',
      productId: item.productId?.toLowerCase() ?? null,
      costTotalVnd: item.costTotalVnd,
      boughtQuantity: item.quantity,
      returnedBefore: item.returnedQuantity,
    });
  }

  if (planned.some((line) => (line.kind === 'product') !== (line.handling !== null)))
    return { ok: false, code: 'RETURN_HANDLING_INVALID' };

  const requested = new Map<string, number>();
  for (const line of planned) {
    const total = (requested.get(line.orderItemId) ?? 0) + line.quantity;
    if (line.returnedBefore + total > line.boughtQuantity)
      return { ok: false, code: 'RETURN_QUANTITY_EXCEEDED' };
    requested.set(line.orderItemId, total);
  }
  return { ok: true, lines: planned };
}

/** Canonical sha256 of a return request, compared on an Idempotency-Key replay. Line order and the
 * case of ids do not matter; nothing here is logged or stored but the hash. */
export function orderReturnRequestHash(input: {
  userId: string;
  customerId: string;
  orderId: string;
  reason: string;
  lines: readonly OrderReturnLineInput[];
}): string {
  const lines = input.lines
    .map((line) =>
      JSON.stringify([line.orderItemId.toLowerCase(), line.quantity, line.valueVnd, line.handling]),
    )
    .sort();
  return createHash('sha256')
    .update(
      JSON.stringify({
        u: input.userId.toLowerCase(),
        c: input.customerId.toLowerCase(),
        o: input.orderId.toLowerCase(),
        r: input.reason.trim(),
        l: lines,
      }),
    )
    .digest('hex');
}
