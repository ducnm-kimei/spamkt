// S25-05: client-side stock hints for the retail sale screen (sellable quantity, other warehouses,
// 422 shortage mapping). The server remains authoritative.
import { DISPLAY_TIME_ZONE } from '@spamkt/shared';
import { ApiError } from '@/lib/api/client';
import { expiryStatus } from '@/lib/inventory/stock';

export type LotRow = {
  productId: string;
  warehouseId: string;
  lotCode: string | null;
  quantity: string;
  expiryDate: string | null;
};

export type OtherStock = { warehouseId: string; name: string; sellable: number };
export type StockState = 'ok' | 'locked';

export type ShortageHint = {
  productId: string;
  requested: number;
  available: number;
  others: { warehouseId: string; name: string; branchId: string; available: number }[];
};

const DECIMAL_RE = /^\d+(\.\d+)?$/;

export function todayInVn(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: DISPLAY_TIME_ZONE }).format(now);
}

export function floorOfDecimalSum(values: readonly string[]): number {
  const valid = values.filter((value) => DECIMAL_RE.test(value));
  let maxFraction = 0;
  for (const value of valid) {
    const dot = value.indexOf('.');
    if (dot >= 0) maxFraction = Math.max(maxFraction, value.length - dot - 1);
  }
  const scale = 10n ** BigInt(maxFraction);
  let sum = 0n;
  for (const value of valid) {
    const [whole = '0', fraction = ''] = value.split('.');
    const fractionScaled = fraction.padEnd(maxFraction, '0');
    sum += BigInt(whole) * scale + (fractionScaled === '' ? 0n : BigInt(fractionScaled));
  }
  const floored = sum / scale;
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  return floored > maxSafe ? Number.MAX_SAFE_INTEGER : Number(floored);
}

export function sellableOfRows(rows: readonly LotRow[], today: string): number {
  return floorOfDecimalSum(
    rows
      .filter((row) => expiryStatus(row.expiryDate, today) !== 'expired')
      .map((row) => row.quantity),
  );
}

export function sellableByProduct(
  rows: readonly LotRow[],
  today: string,
): ReadonlyMap<string, number> {
  const byProduct = new Map<string, LotRow[]>();
  for (const row of rows) {
    const list = byProduct.get(row.productId);
    if (list) list.push(row);
    else byProduct.set(row.productId, [row]);
  }
  const result = new Map<string, number>();
  for (const [productId, group] of byProduct) {
    result.set(productId, sellableOfRows(group, today));
  }
  return result;
}

export function otherWarehouses(
  rows: readonly LotRow[],
  defaultWarehouseId: string,
  today: string,
  names: ReadonlyMap<string, string>,
): OtherStock[] {
  const byWarehouse = new Map<string, LotRow[]>();
  for (const row of rows) {
    if (row.warehouseId === defaultWarehouseId) continue;
    const list = byWarehouse.get(row.warehouseId);
    if (list) list.push(row);
    else byWarehouse.set(row.warehouseId, [row]);
  }
  const result: OtherStock[] = [];
  for (const [warehouseId, group] of byWarehouse) {
    const sellable = sellableOfRows(group, today);
    if (sellable <= 0) continue;
    result.push({ warehouseId, name: names.get(warehouseId) ?? '', sellable });
  }
  result.sort((a, b) => {
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    if (a.warehouseId < b.warehouseId) return -1;
    if (a.warehouseId > b.warehouseId) return 1;
    return 0;
  });
  return result;
}

export function stockState(quantity: number, sellable: number | null): StockState {
  if (sellable === null) return 'ok';
  return quantity > sellable ? 'locked' : 'ok';
}

export function shortagesFromError(error: unknown): ShortageHint[] {
  if (
    !(error instanceof ApiError) ||
    error.status !== 422 ||
    error.code !== 'ORDER_INSUFFICIENT_STOCK'
  ) {
    return [];
  }
  const shortages = error.problem?.details?.shortages ?? [];
  return shortages.map((shortage) => ({
    productId: shortage.productId,
    requested: shortage.requested,
    available: floorOfDecimalSum([shortage.available]),
    others: shortage.otherWarehouses.map((other) => ({
      warehouseId: other.warehouseId,
      name: other.name,
      branchId: other.branchId,
      available: floorOfDecimalSum([other.available]),
    })),
  }));
}
