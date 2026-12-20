import type { LowStockAlert, MinLevel, StockBalance } from '@spamkt/shared';

type Pair = Pick<MinLevel, 'warehouseId' | 'productId'>;
const pairKey = (p: Pair) =>
  JSON.stringify([p.warehouseId.toLowerCase(), p.productId.toLowerCase()]);
type Balance = Omit<StockBalance, 'updatedAt'>;
type Row = Balance & {
  key: string;
  minQuantity: string | null;
  minimumVersion: number | null;
  lowStock: boolean | null;
  synthetic: boolean;
};

export function projectStockMinimumRows(input: {
  balances: readonly StockBalance[];
  levels: readonly MinLevel[];
  lowStockAlerts: readonly LowStockAlert[];
  balancesComplete: boolean;
  levelsComplete: boolean;
  lowStockComplete: boolean;
  filters: Partial<Pair> & { lotCode?: string };
}): Row[] {
  const levels = new Map(input.levels.map((l) => [pairKey(l), l]));
  const alerted = new Set(input.lowStockAlerts.map(pairKey));
  const occupied = new Set<string>();
  const rows = new Map<string, Row>();
  const filter = input.filters;
  function emit(balance: Balance, synthetic: boolean) {
    const warehouseId = balance.warehouseId.toLowerCase();
    const productId = balance.productId.toLowerCase();
    const { productCode, productName, baseUnit, lotCode, expiryDate, quantity, unitCostVnd } =
      balance;
    if (filter.warehouseId && warehouseId !== filter.warehouseId.toLowerCase()) return;
    if (filter.productId && productId !== filter.productId.toLowerCase()) return;
    if (filter.lotCode !== undefined && lotCode !== (filter.lotCode || null)) return;
    const key = JSON.stringify([warehouseId, productId, lotCode]);
    if (rows.has(key)) return;
    const pair = pairKey(balance);
    occupied.add(pair);
    const level = levels.get(pair);
    rows.set(key, {
      key,
      warehouseId,
      productId,
      productCode,
      productName,
      baseUnit,
      lotCode,
      expiryDate,
      quantity,
      ...(unitCostVnd === undefined ? {} : { unitCostVnd }),
      synthetic,
      minimumVersion: level?.version ?? null,
      minQuantity: level?.minQuantity ?? null,
      lowStock: input.lowStockComplete ? alerted.has(pair) : null,
    });
  }
  for (const b of input.balances) {
    // A positive lot outside the filter still rules out a synthetic zero.
    if (!b.quantity.startsWith('-') && /[1-9]/.test(b.quantity)) occupied.add(pairKey(b));
    emit(b, false);
  }
  if (input.balancesComplete && input.levelsComplete && !filter.lotCode) {
    for (const [pair, level] of levels) {
      if (!occupied.has(pair))
        emit({ ...level, quantity: '0.000', lotCode: null, expiryDate: null }, true);
    }
  }
  return Array.from(rows.values());
}
