import { minLevelsPutBodySchema, PURCHASE_ORDER_LINES_MAX, type AlertPage } from '@spamkt/shared';
import type { PurchaseOrderCatalogs, PurchaseOrderLineDraft } from './purchase-order-form';

function thousandths(value: string): bigint | null {
  if (!/^\d+(\.\d{1,3})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(`${whole}${fraction.padEnd(3, '0')}`);
}

export function buildPurchasePrefill(input: {
  warehouseId: string;
  alerts: readonly AlertPage['items'][number][];
  products: readonly PurchaseOrderCatalogs['products'][number][];
}) {
  const warehouse = input.warehouseId.toLowerCase();
  const uuid = minLevelsPutBodySchema.shape.warehouseId;
  const validWarehouse = uuid.safeParse(warehouse).success;
  const catalog = new Map(input.products.map((p) => [p.id.toLowerCase(), p]));
  const snapshots = new Map<string, { quantity: bigint; minimum: bigint; unit: string }>();
  const excluded = new Set<string>();
  const conflicting = new Set<string>();
  for (const a of input.alerts) {
    const id = a.productId.toLowerCase();
    if (
      !validWarehouse ||
      !uuid.safeParse(id).success ||
      a.kind !== 'low_stock' ||
      a.warehouseId.toLowerCase() !== warehouse
    ) {
      excluded.add(id);
      continue;
    }
    const quantity = thousandths(a.quantity);
    const minimum = thousandths(a.minQuantity);
    if (quantity === null || minimum === null) {
      excluded.add(id);
      continue;
    }
    const previous = snapshots.get(id);
    if (!previous) snapshots.set(id, { quantity, minimum, unit: a.baseUnit });
    else if (
      previous.quantity !== quantity ||
      previous.minimum !== minimum ||
      previous.unit !== a.baseUnit
    )
      conflicting.add(id);
  }
  const lines: PurchaseOrderLineDraft[] = [];
  for (const id of [...snapshots.keys()].sort()) {
    if (conflicting.has(id)) continue;
    const { quantity, minimum, unit } = snapshots.get(id)!;
    const product = catalog.get(id);
    if (product?.status !== 'active' || product.baseUnit !== unit || minimum <= quantity) {
      excluded.add(id);
      continue;
    }
    const digits = (minimum - quantity).toString().padStart(4, '0');
    lines.push({
      key: id,
      productId: id,
      unit,
      factor: '1',
      quantity: `${digits.slice(0, -3)},${digits.slice(-3)}`,
    });
  }
  return {
    lines,
    excludedProductIds: [...excluded].sort(),
    conflictingProductIds: [...conflicting].sort(),
    requiresSelection: lines.length > PURCHASE_ORDER_LINES_MAX,
  };
}
