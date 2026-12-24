import type { StockBalance } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  buildDocumentBody,
  newLine,
  type DocumentFormKind,
  type LineDraft,
} from '../lib/inventory/document-form';
import type { Product } from '../lib/inventory/products';
import { compareQuantities, groupBalances, sumQuantities } from '../lib/inventory/stocked-products';

const A = '0190b2c0-0000-7000-8000-0000000000a1';
const B = '0190b2c0-0000-7000-8000-0000000000b2';
const W1 = '0190b2c0-0000-7000-8000-000000000002';
const W2 = '0190b2c0-0000-7000-8000-000000000003';

const productA: Product = {
  id: A,
  code: 'VT01',
  name: 'Tinh chất',
  category: null,
  kind: 'consumable',
  baseUnit: 'ống',
  units: [],
  status: 'active',
  version: 1,
  imageUrl: null,
  hasImage: false,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const productB: Product = { ...productA, id: B, code: 'VT02', name: 'Mặt nạ' };

const balance = (
  product: Product,
  quantity: string,
  lotCode: string | null = 'L1',
): StockBalance => ({
  warehouseId: W1,
  productId: product.id,
  productCode: product.code,
  productName: product.name,
  baseUnit: product.baseUnit,
  lotCode,
  expiryDate: null,
  quantity,
  updatedAt: '2026-12-01T00:00:00Z',
});

const line = (key: string, values: Partial<LineDraft> = {}): LineDraft => ({
  ...newLine(key),
  product: productA,
  unit: 'ống',
  quantity: '1',
  ...values,
});

describe('sumQuantities', () => {
  it.each([
    [['0.100', '0.200'], '0.300'],
    [['1.500', '2.500'], '4.000'],
    [[], '0'],
    [['99999999999.999', '0.001'], '100000000000.000'],
    [['12.000'], '12.000'],
  ] as const)('sums %j to %s', (values, expected) => {
    expect(sumQuantities(values)).toBe(expected);
  });
});

describe('compareQuantities', () => {
  it('compares quantities at arbitrary scale', () => {
    expect(compareQuantities('10.000', '9.999')).toBe(1);
    expect(compareQuantities('9.999', '10.000')).toBe(-1);
    expect(compareQuantities('1.500', '1.5')).toBe(0);
    expect(compareQuantities('-1.000', '0.000')).toBe(-1);
  });
});

describe('groupBalances', () => {
  it('groups consecutive rows by product and sums lots', () => {
    const rows = [
      balance(productA, '1.500', 'L1'),
      balance(productA, '2.500', 'L2'),
      balance(productA, '8.000', 'L3'),
      balance(productB, '4.000', 'L4'),
    ];
    expect(groupBalances(rows, true)).toEqual([
      {
        productId: A,
        code: 'VT01',
        name: 'Tinh chất',
        baseUnit: 'ống',
        quantity: '12.000',
        lotCount: 3,
      },
      {
        productId: B,
        code: 'VT02',
        name: 'Mặt nạ',
        baseUnit: 'ống',
        quantity: '4.000',
        lotCount: 1,
      },
    ]);
  });

  it('counts no lots for rows without a lot code and skips non-positive rows', () => {
    const rows = [
      balance(productA, '3.000', null),
      balance(productA, '0.000', 'L1'),
      balance(productB, '0.000', 'L2'),
    ];
    expect(groupBalances(rows, true)).toEqual([
      {
        productId: A,
        code: 'VT01',
        name: 'Tinh chất',
        baseUnit: 'ống',
        quantity: '3.000',
        lotCount: 0,
      },
    ]);
  });

  it('drops the last group when pages are incomplete and returns empty for no rows', () => {
    const rows = [balance(productA, '1.000', 'L1'), balance(productB, '2.000', 'L2')];
    expect(groupBalances(rows, false)).toEqual([
      {
        productId: A,
        code: 'VT01',
        name: 'Tinh chất',
        baseUnit: 'ống',
        quantity: '1.000',
        lotCount: 1,
      },
    ]);
    expect(groupBalances([], true)).toEqual([]);
    expect(groupBalances([], false)).toEqual([]);
  });
});

describe('buildDocumentBody out-of-stock guard', () => {
  const build = (
    kind: DocumentFormKind,
    outOfStockProductIds?: ReadonlySet<string>,
    lines: LineDraft[] = [line('one')],
  ) =>
    buildDocumentBody({
      kind,
      warehouseId: W1,
      destWarehouseId: kind === 'transfer' ? W2 : '',
      note: '',
      lines,
      ...(outOfStockProductIds ? { outOfStockProductIds } : {}),
    });

  it.each(['transfer', 'disposal'] as const)(
    'blocks %s lines whose product is out of stock',
    (kind) => {
      expect(build(kind, new Set([productA.id]))).toEqual({
        ok: false,
        lineErrors: { one: 'notInStock' },
      });
    },
  );

  it.each(['receipt', 'stocktake'] as const)('ignores out-of-stock ids for %s', (kind) => {
    expect(build(kind, new Set([productA.id]))).toMatchObject({ ok: true });
  });

  it('allows transfer and disposal when the set is empty, missing or has another product', () => {
    expect(build('transfer')).toMatchObject({ ok: true });
    expect(build('transfer', new Set())).toMatchObject({ ok: true });
    expect(build('disposal', new Set())).toMatchObject({ ok: true });
    expect(build('disposal', new Set(['0190b2c0-0000-7000-8000-0000000000ff']))).toMatchObject({
      ok: true,
    });
  });

  it('keeps product and quantity errors ahead of notInStock', () => {
    const missing = { ...newLine('missing'), quantity: '1' };
    expect(build('transfer', new Set([productA.id]), [missing])).toMatchObject({
      ok: false,
      lineErrors: { missing: 'product' },
    });
    expect(
      build('disposal', new Set([productA.id]), [line('bad', { quantity: '0' })]),
    ).toMatchObject({ ok: false, lineErrors: { bad: 'quantity' } });
  });
});
