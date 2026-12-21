import type { AlertPage, LowStockAlert, LotAlert } from '@spamkt/shared';
import { expect, it } from 'vitest';
import { buildPurchasePrefill } from '../lib/inventory/purchase-prefill';
import {
  buildPurchaseOrderCreate,
  type PurchaseOrderCatalogs,
  type PurchaseOrderLineDraft,
} from '../lib/inventory/purchase-order-form';

type Input = {
  warehouseId: string;
  alerts: AlertPage['items'];
  products: PurchaseOrderCatalogs['products'];
};
type Result = {
  lines: PurchaseOrderLineDraft[];
  excludedProductIds: string[];
  conflictingProductIds: string[];
  requiresSelection: boolean;
};
const warehouseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const id = (i: number) => `bbbbbbbb-bbbb-4bbb-8bbb-${String(i).padStart(12, '0')}`;
const at = '2026-12-01T00:00:00Z';
const product = (productId: string): Input['products'][number] => ({
  id: productId,
  code: 'P',
  name: 'Milk',
  imageUrl: null,
  hasImage: false,
  kind: 'consumable',
  baseUnit: 'ml',
  status: 'active',
  units: [],
  version: 1,
  category: null,
  archivedAt: null,
  createdAt: at,
  updatedAt: at,
});
const alert = (productId: string): LowStockAlert => ({
  kind: 'low_stock',
  warehouseId,
  productId,
  productName: 'Milk',
  productCode: 'P',
  baseUnit: 'ml',
  minQuantity: '1.000',
  quantity: '0.999',
});
const line = (productId: string, quantity = '0,001') => ({
  key: productId,
  productId,
  quantity,
  unit: 'ml',
  factor: '1',
});
const empty: Result = {
  lines: [],
  conflictingProductIds: [],
  excludedProductIds: [],
  requiresSelection: false,
};

it.each([0, 1, 100, 101])('returns all %i suggestions before explicit selection', async (count) => {
  const ids = Array.from({ length: count }, (_, i) => id(i));
  const input = { warehouseId, alerts: ids.map(alert), products: ids.map(product) };
  const before = structuredClone(input);
  const result = await buildPurchasePrefill(input);
  expect(result).toMatchObject({
    ...empty,
    lines: expect.arrayContaining(ids.map((p) => line(p))),
    requiresSelection: count > 100,
  });
  if (typeof result !== 'object') throw new Error('Expected suggestions');
  expect(result.lines).toHaveLength(count);
  expect(input).toStrictEqual(before);
});
it('deduplicates numerically equivalent snapshots and subtracts exact thousandths', async () => {
  const p = id(1);
  const a = { ...alert(p), minQuantity: '99999999999.999', quantity: '0.01' };
  const input = {
    warehouseId,
    products: [product(p.toUpperCase())],
    alerts: [
      a,
      {
        ...a,
        productId: p.toUpperCase(),
        warehouseId: warehouseId.toUpperCase(),
        quantity: '0.010',
      },
    ],
  };
  const result = await buildPurchasePrefill(input);
  expect(result).toStrictEqual({ ...empty, lines: [line(p, '99999999999,989')] });
  if (typeof result !== 'object') throw new Error('Expected suggestions');
  expect(
    buildPurchaseOrderCreate(
      { supplierId: '', warehouseId, note: '', lines: result.lines },
      {
        products: input.products,
        suppliers: [],
        warehouses: [
          {
            id: warehouseId,
            status: 'active',
            version: 1,
            name: 'Central',
            branchId: null,
            isDefault: true,
            createdAt: at,
            updatedAt: at,
            archivedAt: null,
          },
        ],
      },
    ),
  ).toMatchObject({ ok: false, errors: { supplierId: 'supplier' } });
});
it.each([true, false])(
  'omits conflicting snapshots regardless of arrival order (%s)',
  async (reverse) => {
    const a = alert(id(1));
    const alerts = [a, { ...a, productId: id(1).toUpperCase(), minQuantity: '2' }, a];
    if (reverse) alerts.splice(0, 1);
    expect(
      await buildPurchasePrefill({
        warehouseId,
        alerts: [...alerts, alert(id(2))],
        products: [product(id(1)), product(id(2))],
      }),
    ).toMatchObject({
      lines: [line(id(2))],
      conflictingProductIds: [id(1)],
      requiresSelection: false,
    });
  },
);
it.each([
  'missing',
  'archived',
  'unit mismatch',
  'zero',
  'negative',
  'expiring',
  'expired',
  'other warehouse',
])('reports %s once, without suggesting a line', async (reason) => {
  const p = id(7);
  const a = alert(p.toUpperCase());
  const lot: LotAlert = {
    warehouseId,
    productId: a.productId,
    productName: a.productName,
    productCode: a.productCode,
    baseUnit: a.baseUnit,
    quantity: a.quantity,
    kind: reason === 'expired' ? 'expired' : 'expiring',
    lotCode: 'L',
    expiryDate: '2026-12-02',
    daysLeft: reason === 'expired' ? -1 : 1,
  };
  const item =
    reason === 'expired' || reason === 'expiring'
      ? lot
      : {
          ...a,
          warehouseId: reason === 'other warehouse' ? id(9) : warehouseId,
          quantity: reason === 'zero' ? '1' : reason === 'negative' ? '2' : a.quantity,
        };
  const catalog = product(p);
  if (reason === 'archived') {
    catalog.status = 'archived';
    catalog.archivedAt = at;
  }
  if (reason === 'unit mismatch') catalog.baseUnit = 'g';
  expect(
    await buildPurchasePrefill({
      warehouseId,
      products: reason === 'missing' ? [] : [catalog],
      alerts: [item, { ...item, productId: p }],
    }),
  ).toStrictEqual({ ...empty, excludedProductIds: [p] });
});
