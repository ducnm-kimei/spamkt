import type { LowStockAlert, MinLevel, StockBalance } from '@spamkt/shared';
import { expect, it } from 'vitest';
import { projectStockMinimumRows } from '../lib/inventory/stock-minimum-view';

type Input = {
  balances: StockBalance[];
  levels: MinLevel[];
  lowStockAlerts: LowStockAlert[];
  balancesComplete: boolean;
  levelsComplete: boolean;
  lowStockComplete: boolean;
  filters: { warehouseId?: string; productId?: string; lotCode?: string };
};
const warehouseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const other = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const productId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const pair = { warehouseId, productId, productCode: 'ML', productName: 'Milk', baseUnit: 'ml' };
const level = { ...pair, version: 4, minQuantity: '20.000' };
const low: LowStockAlert = {
  ...pair,
  kind: 'low_stock',
  quantity: '17.000',
  minQuantity: '20.000',
};
const first = { ...pair, lotCode: 'A', quantity: '12.000', expiryDate: '2026-12-08' };
const updatedAt = '2026-12-01T00:00:00Z';
const key = (lot: string | null) => JSON.stringify([warehouseId, productId, lot]);
const base: Input = {
  balances: [],
  levels: [level],
  lowStockAlerts: [],
  balancesComplete: true,
  levelsComplete: true,
  lowStockComplete: true,
  filters: {},
};

it.each([
  ['5.000', true],
  ['10.000', false],
] as const)(
  'uses server pair membership across both lots (second quantity %s)',
  async (quantity, alerted) => {
    const second = { ...first, lotCode: 'a', quantity, expiryDate: null };
    const input = {
      ...base,
      levels: [{ ...level, productId: productId.toUpperCase() }],
      balances: [first, second, first].map((b) => ({ ...b, updatedAt })),
      lowStockAlerts: alerted
        ? [{ ...low, warehouseId: warehouseId.toUpperCase() }]
        : [{ ...low, warehouseId: other }],
    };
    const before = structuredClone(input);
    const rows = await projectStockMinimumRows(input);
    expect(rows).toHaveLength(2);
    for (const lot of [first, second])
      expect(rows).toContainEqual({
        ...lot,
        key: key(lot.lotCode),
        minQuantity: '20.000',
        minimumVersion: 4,
        lowStock: alerted,
        synthetic: false,
      });
    expect(input).toStrictEqual(before);
  },
);

const zero = { ...pair, lotCode: null, expiryDate: null, quantity: '0.000' };
it('replaces a missing pair with its later real row under the same key', async () => {
  const input = { ...base, levels: [level, level], lowStockAlerts: [low] };
  const expected = {
    ...zero,
    key: key(null),
    minimumVersion: 4,
    minQuantity: '20.000',
    synthetic: true,
    lowStock: true,
  };
  expect(await projectStockMinimumRows(input)).toStrictEqual([expected]);
  expect(
    await projectStockMinimumRows({ ...input, balances: [{ ...zero, updatedAt }] }),
  ).toStrictEqual([{ ...expected, synthetic: false }]);
});
it('preserves the backend lot unit cost only when it is returned', async () => {
  const real = { ...first, updatedAt, unitCostVnd: 12000 };
  const rows = await projectStockMinimumRows({ ...base, balances: [real], levels: [] });
  expect(rows[0]?.unitCostVnd).toBe(12000);
  const withoutCost = await projectStockMinimumRows({
    ...base,
    balances: [{ ...first, updatedAt }],
    levels: [],
  });
  expect(withoutCost).toHaveLength(1);
  expect(Object.hasOwn(withoutCost[0]!, 'unitCostVnd')).toBe(false);
});
it.each([
  { balancesComplete: false },
  { levelsComplete: false },
  { levels: [] },
  { filters: { lotCode: 'A' } },
  { filters: { warehouseId: other } },
  { filters: { productId: other } },
])('does not invent an unstocked pair for %j', async (override) => {
  expect(await projectStockMinimumRows({ ...base, ...override })).toStrictEqual([]);
});
it('filters real rows by exact lot and case-insensitive pair; incomplete alerts mean unknown', async () => {
  const real = { ...first, updatedAt };
  const input = {
    ...base,
    balances: [
      real,
      { ...real, lotCode: 'a' },
      { ...real, productId: other },
      { ...real, warehouseId: other },
    ],
    filters: {
      warehouseId: warehouseId.toUpperCase(),
      productId: productId.toUpperCase(),
      lotCode: 'A',
    },
    lowStockAlerts: [low],
    lowStockComplete: false,
  };
  expect(await projectStockMinimumRows(input)).toStrictEqual([
    {
      ...first,
      key: key('A'),
      minQuantity: '20.000',
      minimumVersion: 4,
      synthetic: false,
      lowStock: null,
    },
  ]);
});
it.each([true, false])(
  'distinguishes zero from no configured minimum (configured=%s)',
  async (configured) => {
    const input = {
      ...base,
      balances: [{ ...first, updatedAt }],
      levels: configured ? [{ ...level, minQuantity: '0.000' }] : [],
    };
    expect(await projectStockMinimumRows(input)).toStrictEqual([
      {
        ...first,
        key: key('A'),
        minQuantity: configured ? '0.000' : null,
        minimumVersion: configured ? 4 : null,
        synthetic: false,
        lowStock: false,
      },
    ]);
  },
);
