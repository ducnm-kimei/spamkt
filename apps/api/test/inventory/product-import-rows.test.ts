// S25-04a: pure tests of the product import planner (no DB, no HTTP).
import { STOCK_LINES_MAX } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { AMBIGUOUS_NAME, importKey } from '../../src/modules/customer/import/import-rows.js';
import {
  contentHashOf,
  documentKeyOf,
  type ExistingProduct,
  planProductImport,
  type ProductImportContext,
  productCodesOf,
  productKey,
} from '../../src/modules/inventory/import/product-import-rows.js';
import type { XlsxCell, XlsxRow } from '../../src/platform/xlsx/read.js';

const WH_A = '0198b0f0-0000-7000-8000-0000000000a1';
const WH_B = '0198b0f0-0000-7000-8000-0000000000b1';
const BR_A = '0198b0f0-0000-7000-8000-0000000000c1';
const BR_B = '0198b0f0-0000-7000-8000-0000000000c2';
const product = (over: Partial<ExistingProduct>): ExistingProduct => ({
  id: '0198b0f0-0000-7000-8000-0000000000d1',
  code: 'SP-OLD',
  name: 'Kem cũ',
  category: 'Chăm sóc',
  kind: 'retail',
  baseUnit: 'hộp',
  salePriceVnd: 100_000,
  status: 'active',
  version: 3,
  ...over,
});
const OLD = product({});
const ARCH = product({ code: 'SP-ARCH', status: 'archived' });
const CON = product({ code: 'SP-CON', kind: 'consumable', baseUnit: 'ml', salePriceVnd: null });
const base: ProductImportContext = {
  products: new Map([
    [productKey('SP-OLD'), OLD],
    [productKey('SP-ARCH'), ARCH],
    [productKey('SP-CON'), CON],
  ]),
  warehouses: new Map([
    [importKey('Kho A'), WH_A],
    [importKey('Kho B'), WH_B],
    [importKey('Kho Trùng'), AMBIGUOUS_NAME],
  ]),
  warehouseBranch: new Map([
    [WH_A, BR_A],
    [WH_B, BR_B],
  ]),
  costCoverage: { all: true, branchIds: [] },
};
const ctxWith = (extra: Partial<ProductImportContext>): ProductImportContext => ({
  ...base,
  ...extra,
});

type Fields = {
  code?: string;
  name?: string;
  category?: string;
  kind?: string;
  unit?: string;
  price?: string;
  warehouse?: string;
  quantity?: string;
  cost?: string;
  lot?: string;
  expiry?: string;
};
const cell = (value: string | undefined): XlsxCell =>
  value === undefined || value === '' ? { text: '', kind: 'empty' } : { text: value, kind: 'text' };
const row = (f: Fields, rowNumber = 2): XlsxRow => ({
  rowNumber,
  cells: [
    f.code,
    f.name,
    f.category,
    f.kind,
    f.unit,
    f.price,
    f.warehouse,
    f.quantity,
    f.cost,
    f.lot,
    f.expiry,
  ].map(cell),
});
/** A valid new retail product row; overrides replace single cells. */
const newRow = (over: Fields = {}): Fields => ({
  code: 'SP-NEW',
  name: 'Sản phẩm mới',
  kind: 'retail',
  unit: 'cái',
  ...over,
});
const rowsOf = (list: Fields[]): XlsxRow[] => list.map((f, i) => row(f, i + 2));
const codes = (list: Fields[], ctx = base) =>
  planProductImport(rowsOf(list), ctx).entries.map((e) => e.code);
const planOf = (list: Fields[], ctx = base) => planProductImport(rowsOf(list), ctx);

describe('planProductImport: row rules', () => {
  it('skips all-blank rows and keeps the real row numbers', () => {
    const plan = planProductImport([row({}, 2), row(newRow(), 4)], base);
    expect(plan.entries).toEqual([{ row: 4 }]);
  });

  it.each<[string, Fields]>([
    ['blank code', newRow({ code: '', name: 'x' })],
    ['41 chars', newRow({ code: 'a'.repeat(41) })],
  ])('rejects a code that is %s', (_n, f) => {
    // A row whose only content is not the code still counts as a row.
    expect(codes([f])).toEqual(['code_invalid']);
  });

  it('merges the cells of one code and rejects a new product that stays nameless', () => {
    expect(codes([newRow({ name: '' })])).toEqual(['name_invalid']);
    const plan = planOf([newRow({ name: '' }), newRow({ name: 'Có tên' })]);
    expect(plan.entries).toEqual([{ row: 2 }, { row: 3 }]);
    expect(plan.products).toHaveLength(1);
    expect(plan.products[0]!.name).toBe('Có tên');
  });

  it('reports the first missing of name, kind and unit for a new product', () => {
    expect(codes([newRow({ kind: '' })])).toEqual(['kind_invalid']);
    expect(codes([newRow({ unit: '' })])).toEqual(['base_unit_invalid']);
    expect(planOf([newRow({ kind: '' })]).products).toEqual([]);
  });

  it.each<[string, string, string | undefined, 'retail' | 'consumable' | undefined]>([
    ['xyz', 'kind_invalid', 'kind_invalid', undefined],
    ['Bán lẻ', 'ok', undefined, 'retail'],
    ['RETAIL', 'ok', undefined, 'retail'],
    ['Tiêu hao', 'ok', undefined, 'consumable'],
  ])('reads kind %s', (kind, _n, code, expected) => {
    const plan = planOf([newRow({ kind })]);
    expect(plan.entries[0]!.code).toBe(code);
    expect(plan.products[0]?.kind).toBe(expected);
  });

  it('rejects over-long name, category and unit', () => {
    expect(codes([newRow({ name: 'a'.repeat(201) })])).toEqual(['name_invalid']);
    expect(codes([newRow({ category: 'a'.repeat(61) })])).toEqual(['category_invalid']);
    expect(codes([newRow({ unit: 'a'.repeat(21) })])).toEqual(['base_unit_invalid']);
  });

  it('reads prices with thousands separators and refuses negative or consumable prices', () => {
    expect(planOf([newRow({ price: '1.500.000' })]).products[0]!.salePriceVnd).toBe(1_500_000);
    expect(codes([newRow({ price: '-5' })])).toEqual(['price_invalid']);
    expect(codes([newRow({ kind: 'consumable', price: '5000' })])).toEqual(['price_on_consumable']);
  });

  it.each(['abc', '1.2345', '1,5'])('rejects quantity %s', (quantity) => {
    expect(codes([newRow({ quantity, warehouse: 'Kho A' })])).toEqual(['quantity_invalid']);
  });
  it('rejects quantity 0 with a warehouse, cost, lot or expiry', () => {
    for (const extra of [
      { warehouse: 'Kho A' },
      { cost: '1000' },
      { lot: 'L1' },
      { expiry: '01/03/2027' },
    ])
      expect(codes([newRow({ quantity: '0', ...extra })])).toEqual(['quantity_invalid']);
  });
  it('treats a blank quantity as a product-only row', () => {
    const plan = planOf([newRow()]);
    expect(plan.entries).toEqual([{ row: 2 }]);
    expect(plan.lines).toEqual([]);
    expect(plan.products).toHaveLength(1);
  });

  it('resolves the warehouse of a stock line', () => {
    const at = (warehouse: string) => codes([newRow({ quantity: '5', warehouse })]);
    expect(at('')).toEqual(['warehouse_required']);
    expect(at('kho zzz')).toEqual(['warehouse_not_found']);
    expect(at('Kho Trùng')).toEqual(['warehouse_ambiguous']);
    expect(at('kho a')).toEqual([undefined]);
  });

  it('checks the cost value and the cost coverage of the warehouse branch', () => {
    const f = newRow({ quantity: '5', warehouse: 'Kho A', cost: '12000' });
    expect(codes([{ ...f, cost: 'x' }])).toEqual(['cost_invalid']);
    expect(codes([f], ctxWith({ costCoverage: null }))).toEqual(['cost_forbidden']);
    expect(codes([f], ctxWith({ costCoverage: { all: false, branchIds: [BR_B] } }))).toEqual([
      'cost_forbidden',
    ]);
    expect(codes([f], ctxWith({ costCoverage: { all: false, branchIds: [BR_A] } }))).toEqual([
      undefined,
    ]);
    const blank = planOf([{ ...f, cost: '' }], ctxWith({ costCoverage: null }));
    expect(blank.entries).toEqual([{ row: 2 }]);
    expect(blank.counts.linesWithoutCost).toBe(1);
  });

  it('validates lot codes', () => {
    const at = (lot: string) => codes([newRow({ quantity: '5', warehouse: 'Kho A', lot })]);
    expect(at('NB-1')).toEqual(['lot_invalid']);
    expect(at('A#2')).toEqual(['lot_invalid']);
    expect(at('a'.repeat(41))).toEqual(['lot_invalid']);
    expect(at('LOT-1')).toEqual([undefined]);
  });

  it('reads expiry dates as ISO or dd/mm/yyyy and rejects impossible days', () => {
    const at = (expiry: string) =>
      planOf([newRow({ quantity: '5', warehouse: 'Kho A', lot: 'L1', expiry })]);
    expect(at('31/02/2027').entries[0]!.code).toBe('expiry_invalid');
    expect(at('2027-03-01').lines[0]!.expiryDate).toBe('2027-03-01');
    expect(at('01/03/2027').lines[0]!.expiryDate).toBe('2027-03-01');
    expect(at('2027-03-01T00:00:00.000Z').lines[0]!.expiryDate).toBe('2027-03-01');
  });

  it('plans a line with blank lot as an empty lot code', () => {
    const plan = planOf([newRow({ quantity: '2.5', warehouse: 'Kho A', cost: '9.000' })]);
    expect(plan.lines).toEqual([
      {
        row: 2,
        key: productKey('SP-NEW'),
        warehouseId: WH_A,
        quantity: '2.5',
        lotCode: '',
        expiryDate: null,
        unitCostVnd: 9000,
      },
    ]);
  });
});

describe('planProductImport: existing products and merging', () => {
  it.each<[string, Fields, string]>([
    ['other kind', { code: 'SP-OLD', kind: 'consumable' }, 'kind_mismatch'],
    ['other unit', { code: 'SP-OLD', unit: 'chai' }, 'base_unit_mismatch'],
    ['archived', { code: 'SP-ARCH' }, 'product_archived'],
  ])('rejects an existing product with %s', (_n, f, code) => {
    expect(codes([f])).toEqual([code]);
  });

  it('keeps stored values for blank cells and plans no change', () => {
    const plan = planOf([{ code: 'SP-OLD', quantity: '3', warehouse: 'Kho A' }]);
    expect(plan.entries).toEqual([{ row: 2 }]);
    expect(plan.products).toHaveLength(1);
    expect(plan.products[0]!.existing).toBe(OLD);
    expect(plan.products[0]!.next).toBeUndefined();
    expect(plan.products[0]!).toMatchObject({ name: 'Kem cũ', kind: 'retail', baseUnit: 'hộp' });
    expect(plan.counts).toMatchObject({ newProducts: 0, existingProducts: 1, stockLines: 1 });
  });

  it('plans the changed name, category and price of an existing product', () => {
    const plan = planOf([{ code: 'sp-old', name: 'Kem mới', price: '120.000' }]);
    expect(plan.products[0]!.next).toEqual({
      name: 'Kem mới',
      category: 'Chăm sóc',
      salePriceVnd: 120_000,
    });
  });

  it('refuses a price on an existing consumable', () => {
    expect(codes([{ code: 'SP-CON', price: '1000' }])).toEqual(['price_on_consumable']);
  });

  it('groups codes by key and rejects later conflicting rows', () => {
    const plan = planOf([
      newRow({ code: 'sp-1', quantity: '1', warehouse: 'Kho A' }),
      newRow({ code: 'SP-1', quantity: '2', warehouse: 'Kho B' }),
    ]);
    expect(plan.products).toHaveLength(1);
    expect(plan.lines).toHaveLength(2);
    expect(plan.products[0]!.code).toBe('sp-1');
    const conflict = codes([newRow({ code: 'X1', name: 'A' }), newRow({ code: 'x1', name: 'B' })]);
    expect(conflict).toEqual([undefined, 'product_conflict']);
  });

  it('lets a rejected row contribute nothing', () => {
    const plan = planOf([
      newRow({ code: 'X1', name: 'A', quantity: 'abc', warehouse: 'Kho A' }),
      newRow({ code: 'X1', name: 'B' }),
    ]);
    expect(plan.entries.map((e) => e.code)).toEqual(['quantity_invalid', undefined]);
    expect(plan.products[0]!.name).toBe('B');
  });

  it('accepts the same lot with another expiry on both rows', () => {
    const plan = planOf([
      newRow({ quantity: '1', warehouse: 'Kho A', lot: 'L1', expiry: '01/03/2027' }),
      newRow({ quantity: '1', warehouse: 'Kho A', lot: 'L1', expiry: '01/04/2027' }),
    ]);
    expect(plan.entries).toEqual([{ row: 2 }, { row: 3 }]);
  });

  it('keeps a formula-looking name as text and never puts cell text in the entries', () => {
    const plan = planOf([newRow({ name: '=1+1' })]);
    expect(plan.products[0]!.name).toBe('=1+1');
    expect(JSON.stringify(plan.entries)).not.toContain('=1+1');
  });
});

describe('planProductImport: documents', () => {
  it('chunks 201 lines of one warehouse into 200 + 1', () => {
    const list = Array.from({ length: STOCK_LINES_MAX + 1 }, (_, i) =>
      newRow({ code: `P${i}`, quantity: '1', warehouse: 'Kho A' }),
    );
    const plan = planOf(list);
    expect(plan.documents.map((d) => [d.warehouseId, d.chunk, d.lines.length])).toEqual([
      [WH_A, 0, 200],
      [WH_A, 1, 1],
    ]);
    expect(plan.counts).toMatchObject({ stockLines: 201, documents: 2, valid: 201 });
  });

  it('merges rows of the same explicit lot, cost and expiry into one line with the exact sum', () => {
    const lot = { warehouse: 'Kho A', lot: 'L1', cost: '1000', expiry: '31/12/2028' };
    const plan = planOf([
      newRow({ ...lot, quantity: '1' }),
      newRow({ ...lot, quantity: '2.5' }),
      newRow({ ...lot, quantity: '0.125' }),
    ]);
    expect(plan.entries).toEqual([{ row: 2 }, { row: 3 }, { row: 4 }]);
    expect(plan.lines).toHaveLength(1);
    expect(plan.lines[0]).toMatchObject({
      row: 2,
      warehouseId: WH_A,
      quantity: '3.625',
      lotCode: 'L1',
      expiryDate: '2028-12-31',
      unitCostVnd: 1000,
    });
    expect(plan.documents.map((d) => d.lines.length)).toEqual([1]);
    expect(plan.counts).toMatchObject({ valid: 3, invalid: 0, stockLines: 1, documents: 1 });
  });

  it('keeps lines apart that differ in cost, expiry, lot, warehouse or product', () => {
    const lot = {
      warehouse: 'Kho A',
      lot: 'L1',
      cost: '1000',
      expiry: '31/12/2028',
      quantity: '1',
    };
    const plan = planOf([
      newRow(lot),
      newRow({ ...lot, cost: '2000' }),
      newRow({ ...lot, expiry: '01/01/2029' }),
      newRow({ ...lot, lot: 'L2' }),
      newRow({ ...lot, warehouse: 'Kho B' }),
      newRow({ ...lot, code: 'SP-OTHER' }),
    ]);
    expect(plan.lines).toHaveLength(6);
    expect(plan.counts).toMatchObject({ valid: 6, stockLines: 6 });
  });

  it('keeps blank-lot rows as separate lines and counts lines without cost after merging', () => {
    const blank = planOf([
      newRow({ warehouse: 'Kho A', quantity: '1' }),
      newRow({ warehouse: 'Kho A', quantity: '2' }),
    ]);
    expect(blank.lines.map((l) => l.quantity)).toEqual(['1', '2']);
    const same = { warehouse: 'Kho A', lot: 'L1' };
    const plan = planOf([
      newRow({ ...same, quantity: '1' }),
      newRow({ ...same, quantity: '2' }),
      newRow({ ...same, lot: 'L2', quantity: '1', cost: '500' }),
    ]);
    expect(plan.counts).toMatchObject({ stockLines: 2, linesWithoutCost: 1 });
  });

  it('rejects the later row whose merged sum exceeds the quantity bound', () => {
    const lot = { warehouse: 'Kho A', lot: 'L1' };
    const plan = planOf([
      newRow({ ...lot, quantity: '99999999999.999' }),
      newRow({ ...lot, quantity: '0.001' }),
    ]);
    expect(plan.entries.map((e) => e.code)).toEqual([undefined, 'quantity_invalid']);
    expect(plan.lines.map((l) => l.quantity)).toEqual(['99999999999.999']);
    expect(plan.counts).toMatchObject({ valid: 1, invalid: 1, stockLines: 1 });
  });

  it('orders the documents of two warehouses by first appearance', () => {
    const plan = planOf([
      newRow({ code: 'P1', quantity: '1', warehouse: 'Kho B' }),
      newRow({ code: 'P2', quantity: '1', warehouse: 'Kho A' }),
      newRow({ code: 'P3', quantity: '1', warehouse: 'Kho B' }),
    ]);
    expect(plan.documents.map((d) => [d.warehouseId, d.lines.length])).toEqual([
      [WH_B, 2],
      [WH_A, 1],
    ]);
  });
});

describe('contentHashOf, documentKeyOf, productCodesOf', () => {
  const list = [newRow({ quantity: '1', warehouse: 'Kho A' }), newRow({ code: 'P2' })];
  it('hashes content without row numbers', () => {
    const hash = contentHashOf(rowsOf(list));
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    const shifted = list.map((f, i) => row(f, i + 40));
    expect(contentHashOf(shifted)).toBe(hash);
    expect(contentHashOf([row({}, 2), ...shifted, row({}, 90)])).toBe(hash);
    expect(contentHashOf(rowsOf([{ ...list[0]!, quantity: '2' }, list[1]!]))).not.toBe(hash);
    expect(planOf(list).contentSha256).toBe(hash);
  });

  it('derives document keys of at most 100 characters that differ by every input', () => {
    const hash = contentHashOf(rowsOf(list));
    const key = documentKeyOf(hash, WH_A, 0);
    expect(key.length).toBeLessThanOrEqual(100);
    expect(key).toMatch(/^pi-[0-9a-f]{64}$/u);
    expect(documentKeyOf(hash, WH_A.toUpperCase(), 0)).toBe(key);
    expect(documentKeyOf(contentHashOf(rowsOf([list[1]!])), WH_A, 0)).not.toBe(key);
    expect(documentKeyOf(hash, WH_B, 0)).not.toBe(key);
    expect(documentKeyOf(hash, WH_A, 1)).not.toBe(key);
  });

  it('lists distinct normalized codes in order of appearance', () => {
    expect(
      productCodesOf(rowsOf([{ code: 'B1' }, { code: ' b1 ' }, { name: 'x' }, { code: 'A1' }])),
    ).toEqual(['b1', 'a1']);
  });
});
