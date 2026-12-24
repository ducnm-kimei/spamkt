// S8-06: pure inventory rules (US-INV-02, -04, -06; erd.md §17). Table tests written first.
import { describe, expect, it } from 'vitest';
import * as inventory from './inventory.ts';
import {
  allocateSaleReturn,
  INVENTORY_ERROR_CODES,
  PURCHASE_ORDER_LINES_MAX,
  PURCHASE_ORDER_STATUSES,
  STOCK_DOCUMENT_CODE_PREFIX,
  STOCK_DOCUMENT_KINDS,
  STOCK_LINES_MAX,
  STOCK_TRANSFER_LINES_MAX,
  STOCK_MOVEMENT_KINDS,
  checkNormSet,
  consumptionOptionsSchema,
  convertToBaseQuantity,
  isMovementSignValid,
  movementKindsOf,
  normSetSchema,
  normSetPutSchema,
  productCreateSchema,
  productPageSchema,
  productSchema,
  productUpdateSchema,
  purchaseOrderApproveSchema,
  purchaseOrderCode,
  purchaseOrderCreateSchema,
  purchaseOrderPageSchema,
  purchaseOrderReasonSchema,
  purchaseOrderSchema,
  purchaseOrderTransition,
  purchaseOrderUpdateSchema,
  supplierCreateSchema,
  supplierPageSchema,
  supplierSchema,
  supplierUpdateSchema,
  warehouseCreateSchema,
  warehousePageSchema,
  warehouseSchema,
  warehouseUpdateSchema,
  stocktakeDifference,
  stockDocumentBodySchema,
  stockConsumptionBodySchema,
  stockDocumentCode,
  stockReceiptBodySchema,
  stockTransferBodySchema,
  stockStocktakeBodySchema,
  stockReversalBodySchema,
  purchaseOrderReceiptBodySchema,
  lotDatePart,
  resolveReceiptLot,
  saleLineCostVnd,
  type LotCandidate,
} from './inventory.ts';

const P1 = '0190a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6b';
const P2 = '0190a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6c';
const W1 = '0190a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6d';
const W2 = '0190a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6e';

describe('document kinds and movement signs', () => {
  it('codes and prefixes', () => {
    expect([...STOCK_DOCUMENT_KINDS]).toEqual([
      'receipt',
      'sale_issue',
      'sale_return',
      'consumption',
      'transfer',
      'stocktake',
      'disposal',
      'reversal',
    ]);
    expect(STOCK_DOCUMENT_CODE_PREFIX).toEqual({
      receipt: 'PN',
      consumption: 'XT',
      transfer: 'CK',
      stocktake: 'KK',
      disposal: 'HU',
      reversal: 'DP',
      sale_issue: 'XB',
      sale_return: 'TH',
    });
    expect([...STOCK_MOVEMENT_KINDS]).toEqual([
      'receipt',
      'sale_issue',
      'sale_return',
      'consumption',
      'transfer_out',
      'transfer_in',
      'stocktake',
      'disposal',
      'reversal',
    ]);
    expect(movementKindsOf('transfer')).toEqual(['transfer_out', 'transfer_in']);
    expect(movementKindsOf('receipt')).toEqual(['receipt']);
    expect(movementKindsOf('sale_return')).toEqual(['sale_return']);
  });
  it('generates kind-prefixed codes using Ho Chi Minh dates and the first 20 random bits', () => {
    expect(
      stockDocumentCode('receipt', new Date('2026-12-02T17:30:00Z'), Uint8Array.of(0, 0, 0)),
    ).toBe('PN-261203-AAAA');
    expect(
      stockDocumentCode('disposal', new Date('2026-12-02T16:59:59Z'), Uint8Array.of(255, 255, 255)),
    ).toBe('HU-261202-7777');
    expect(
      stockDocumentCode('receipt', new Date('2026-12-02T17:30:00Z'), Uint8Array.of(1, 35, 69)),
    ).toBe('PN-261203-AERU');
    expect(() => stockDocumentCode('receipt', new Date(), Uint8Array.of(1, 2))).toThrow();
  });
  it.each([
    ['receipt', '5', true],
    ['receipt', '-5', false],
    ['receipt', '0', false],
    ['transfer_in', '1.5', true],
    ['transfer_in', '-1', false],
    ['consumption', '-1', true],
    ['consumption', '1', false],
    ['disposal', '-0.001', true],
    ['disposal', '0.001', false],
    ['transfer_out', '-2', true],
    ['transfer_out', '2', false],
    ['sale_issue', '-2', true],
    ['sale_issue', '2', false],
    ['sale_return', '2', true],
    ['sale_return', '-2', false],
    ['sale_return', '0', false],
    ['stocktake', '-3', true],
    ['stocktake', '3', true],
    ['stocktake', '0', false],
    ['reversal', '-3', true],
    ['reversal', '3', true],
    ['reversal', '0.000', false],
    ['reversal', 'abc', false],
    ['receipt', '', false],
  ] as const)('%s %s -> %s', (kind, qty, expected) => {
    expect(isMovementSignValid(kind, qty)).toBe(expected);
  });
});

describe('convertToBaseQuantity (exact decimals, no float)', () => {
  it.each([
    ['1', '1', '1.000'],
    ['2', '50', '100.000'],
    ['3', '10', '30.000'],
    ['0.1', '3', '0.300'], // float would give 0.30000000000000004
    ['0.001', '1', '0.001'],
    ['1.5', '0.5', '0.750'],
    ['7', '0.142857', '0.999'], // 0.999999: inexact at 3 digits, rejected
  ] as const)('%s x %s', (q, f, expected) => {
    if (expected === '0.999') {
      expect(convertToBaseQuantity(q, f)).toEqual({ ok: false, error: 'INEXACT' });
    } else {
      expect(convertToBaseQuantity(q, f)).toEqual({ ok: true, quantity: expected });
    }
  });
  it('multi-level box -> tube -> ml by chaining factors', () => {
    const tube = convertToBaseQuantity('1', '5'); // 1 tube = 5 ml
    const box = convertToBaseQuantity('10', '5'); // 1 box = 10 tubes = 50 ml
    expect(tube).toEqual({ ok: true, quantity: '5.000' });
    expect(box).toEqual({ ok: true, quantity: '50.000' });
    expect(convertToBaseQuantity('3', '50')).toEqual({ ok: true, quantity: '150.000' });
  });
  it('rejects rounding: more than 3 fraction digits entered or result', () => {
    expect(convertToBaseQuantity('0.0001', '1')).toEqual({ ok: false, error: 'TOO_MANY_DIGITS' });
    expect(convertToBaseQuantity('1', '0.0005')).toEqual({ ok: false, error: 'INEXACT' });
    expect(convertToBaseQuantity('1', '1.0000001')).toEqual({
      ok: false,
      error: 'TOO_MANY_DIGITS',
    });
  });
  it('rejects zero, negative, malformed, too large', () => {
    for (const q of ['0', '0.000', '-1', '', ' 1', '1e3', '1,5', 'abc', '.5', '1.']) {
      expect(convertToBaseQuantity(q, '1')).toMatchObject({ ok: false });
    }
    expect(convertToBaseQuantity('1', '0')).toMatchObject({ ok: false });
    expect(convertToBaseQuantity('1', '-2')).toMatchObject({ ok: false });
    expect(convertToBaseQuantity('99999999999.999', '1')).toEqual({
      ok: true,
      quantity: '99999999999.999',
    });
    expect(convertToBaseQuantity('100000000000', '1')).toEqual({
      ok: false,
      error: 'OUT_OF_RANGE',
    });
    expect(convertToBaseQuantity('99999999999', '2')).toEqual({ ok: false, error: 'OUT_OF_RANGE' });
  });
});

describe('stocktakeDifference', () => {
  it.each([
    ['10', '7', '3.000'],
    ['7', '10', '-3.000'],
    ['5.5', '5.5', null],
    ['0', '2.25', '-2.250'],
    ['0.1', '0', '0.100'],
  ] as const)('counted %s current %s', (counted, current, expected) => {
    expect(stocktakeDifference(counted, current)).toBe(expected);
  });
  it('throws on malformed or negative counted', () => {
    expect(() => stocktakeDifference('-1', '0')).toThrow();
    expect(() => stocktakeDifference('x', '0')).toThrow();
  });
});

describe('checkNormSet', () => {
  const line = (productId: string, quantity: string) => ({ productId, quantity });
  it('accepts distinct products with positive quantity', () => {
    expect(checkNormSet([line(P1, '5'), line(P2, '1')])).toEqual({ ok: true });
    expect(checkNormSet([])).toEqual({ ok: true });
  });
  it('rejects duplicate product (case-insensitive id), zero, over 50 lines', () => {
    expect(checkNormSet([line(P1, '5'), line(P1.toUpperCase(), '1')])).toEqual({
      ok: false,
      error: 'NORM_DUPLICATE_PRODUCT',
    });
    expect(checkNormSet([line(P1, '0')])).toEqual({ ok: false, error: 'NORM_INVALID' });
    expect(
      checkNormSet(
        Array.from({ length: 51 }, (_, i) =>
          line(`0190a3c4-5b6d-7e8f-9a0b-${String(i).padStart(12, '0')}`, '1'),
        ),
      ),
    ).toEqual({ ok: false, error: 'NORM_TOO_MANY_LINES' });
  });
});

describe('schemas', () => {
  const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
    s.safeParse(v).success;
  const line = { productId: P1, enteredUnit: 'ống', enteredQuantity: '2' };
  it('receipt/consumption/disposal body', () => {
    expect(ok(stockDocumentBodySchema, { warehouseId: W1, lines: [line] })).toBe(true);
    expect(ok(stockDocumentBodySchema, { warehouseId: W1, lines: [] })).toBe(false);
    expect(
      ok(stockDocumentBodySchema, {
        warehouseId: W1,
        lines: Array.from({ length: STOCK_LINES_MAX }, () => line),
      }),
    ).toBe(true);
    expect(
      ok(stockDocumentBodySchema, {
        warehouseId: W1,
        lines: Array.from({ length: STOCK_LINES_MAX + 1 }, () => line),
      }),
    ).toBe(false);
    expect(
      ok(stockDocumentBodySchema, { warehouseId: W1, lines: [{ ...line, enteredQuantity: 2 }] }),
    ).toBe(false); // numbers (float) refused
    expect(
      ok(stockDocumentBodySchema, {
        warehouseId: W1,
        lines: [{ ...line, lotCode: 'x'.repeat(41) }],
      }),
    ).toBe(false);
    expect(
      ok(stockDocumentBodySchema, {
        warehouseId: W1,
        lines: [{ ...line, expiryDate: '2027-02-30' }],
      }),
    ).toBe(false);
    expect(
      ok(stockDocumentBodySchema, {
        warehouseId: W1,
        lines: [{ ...line, expiryDate: '2027-02-28' }],
      }),
    ).toBe(false); // expiry needs a lot
    expect(
      ok(stockDocumentBodySchema, {
        warehouseId: W1,
        lines: [{ ...line, lotCode: 'L1', expiryDate: '2027-02-28' }],
      }),
    ).toBe(true);
    expect(
      ok(stockDocumentBodySchema, { warehouseId: W1, note: 'x'.repeat(501), lines: [line] }),
    ).toBe(false);
  });
  it('consumption accepts only a route-bound body with one to STOCK_LINES_MAX lines', () => {
    const body = { warehouseId: W1, reasonCode: 'manual', note: 'Consumption', lines: [line] };
    expect(stockConsumptionBodySchema.parse(body)).toEqual(body);
    for (const extra of [{ appointmentId: P2 }, { kind: 'consumption' }])
      expect(ok(stockConsumptionBodySchema, { ...body, ...extra })).toBe(false);
    expect(ok(stockConsumptionBodySchema, { ...body, lines: [] })).toBe(false);
    expect(
      ok(stockConsumptionBodySchema, {
        ...body,
        lines: Array.from({ length: STOCK_LINES_MAX }, () => line),
      }),
    ).toBe(true);
    expect(
      ok(stockConsumptionBodySchema, {
        ...body,
        lines: Array.from({ length: STOCK_LINES_MAX + 1 }, () => line),
      }),
    ).toBe(false);
  });
  it('transfer needs two different warehouses', () => {
    expect(
      ok(stockTransferBodySchema, { warehouseId: W1, destWarehouseId: W2, lines: [line] }),
    ).toBe(true);
    expect(
      ok(stockTransferBodySchema, { warehouseId: W1, destWarehouseId: W1, lines: [line] }),
    ).toBe(false);
    expect(
      ok(stockTransferBodySchema, {
        warehouseId: W1,
        destWarehouseId: W2,
        lines: Array.from({ length: STOCK_TRANSFER_LINES_MAX }, () => line),
      }),
    ).toBe(true);
    expect(
      ok(stockTransferBodySchema, {
        warehouseId: W1,
        destWarehouseId: W2,
        lines: Array.from({ length: STOCK_TRANSFER_LINES_MAX + 1 }, () => line),
      }),
    ).toBe(false);
  });
  it('accepts only the optional reversal reason and note', () => {
    expect(stockReversalBodySchema.safeParse({}).success).toBe(true);
    expect(
      stockReversalBodySchema.safeParse({ reasonCode: 'count_error', note: 'Correction' }).success,
    ).toBe(true);
    expect(stockReversalBodySchema.safeParse({ reasonCode: '', extra: true }).success).toBe(false);
    expect(stockReversalBodySchema.safeParse({ note: 'x'.repeat(501) }).success).toBe(false);
  });
  it('stocktake takes counted quantity, zero allowed', () => {
    const l = { productId: P1, countedQuantity: '0' };
    expect(ok(stockStocktakeBodySchema, { warehouseId: W1, lines: [l] })).toBe(true);
    expect(
      ok(stockStocktakeBodySchema, { warehouseId: W1, lines: [{ ...l, countedQuantity: '-1' }] }),
    ).toBe(false);
    expect(
      ok(stockStocktakeBodySchema, {
        warehouseId: W1,
        lines: [{ ...l, countedQuantity: '1.0001' }],
      }),
    ).toBe(false);
  });
  it('product create with units', () => {
    const base = {
      code: 'SR-01',
      name: 'Serum',
      kind: 'consumable',
      baseUnit: 'ml',
      units: [
        { name: 'ống', factor: '5' },
        { name: 'hộp', factor: '50' },
      ],
    };
    expect(ok(productCreateSchema, base)).toBe(true);
    expect(ok(productCreateSchema, { ...base, kind: 'other' })).toBe(false);
    expect(ok(productCreateSchema, { ...base, code: '' })).toBe(false);
    expect(ok(productCreateSchema, { ...base, code: 'x'.repeat(41) })).toBe(false);
    expect(ok(productCreateSchema, { ...base, units: [{ name: 'ống', factor: '0' }] })).toBe(false);
    expect(
      ok(productCreateSchema, {
        ...base,
        units: [
          { name: 'Ống', factor: '5' },
          { name: 'ống', factor: '6' },
        ],
      }),
    ).toBe(false); // duplicate name
    expect(ok(productCreateSchema, { ...base, units: [{ name: 'ML', factor: '5' }] })).toBe(false); // equals base unit
    expect(
      ok(productCreateSchema, { ...base, units: [{ name: 'ống', factor: '1.1234567' }] }),
    ).toBe(false);
  });
  it('product update rejects duplicate unit names', () => {
    expect(
      ok(productUpdateSchema, {
        expectedVersion: 1,
        units: [
          { name: 'Ống', factor: '5' },
          { name: 'ống', factor: '6' },
        ],
      }),
    ).toBe(false);
    expect(
      ok(productUpdateSchema, { expectedVersion: 1, units: [{ name: 'ống', factor: '5' }] }),
    ).toBe(true);
    expect(ok(productUpdateSchema, { expectedVersion: 1 })).toBe(true);
  });
  it('norm set put', () => {
    expect(
      ok(normSetPutSchema, { expectedVersion: 1, lines: [{ productId: P1, quantity: '5' }] }),
    ).toBe(true);
    expect(ok(normSetPutSchema, { expectedVersion: 0, lines: [] })).toBe(true); // first write
    expect(
      ok(normSetPutSchema, {
        expectedVersion: 1,
        lines: [
          { productId: P1, quantity: '5' },
          { productId: P1, quantity: '1' },
        ],
      }),
    ).toBe(false);
    expect(
      ok(normSetPutSchema, { expectedVersion: 1, lines: [{ productId: P1, quantity: '0' }] }),
    ).toBe(false);
    const invalidDecimal = normSetPutSchema.safeParse({
      expectedVersion: 1,
      lines: [{ productId: P1, quantity: '1.2345' }],
    });
    expect(invalidDecimal.success).toBe(false);
    if (!invalidDecimal.success)
      expect(invalidDecimal.error.issues.some((i) => i.message === 'duplicate product')).toBe(
        false,
      );
  });
  it('error codes', () => {
    expect(INVENTORY_ERROR_CODES.NORM_INVALID).toBe('NORM_INVALID');
    for (const code of [
      'VERSION_CONFLICT',
      'PRODUCT_ARCHIVED',
      'BASE_UNIT_LOCKED',
      'BRANCH_ARCHIVED',
      'WAREHOUSE_NAME_TAKEN',
      'WAREHOUSE_ARCHIVED',
      'LOT_EXPIRY_MISMATCH',
      'LOT_CODE_RESERVED',
      'LOT_CODE_TOO_LONG',
      'LOT_COST_MISMATCH',
      'IDEMPOTENCY_KEY_REUSED',
      'TRANSFER_SAME_WAREHOUSE',
      'WAREHOUSE_NOT_EMPTY',
      'REVERSAL_NOT_ALLOWED',
      'ALREADY_REVERSED',
      'PURCHASE_ORDER_NOT_EDITABLE',
      'INVALID_TRANSITION',
      'SECOND_APPROVER_REQUIRED',
      'SUPPLIER_ARCHIVED',
      'APPOINTMENT_NOT_IN_SERVICE',
      'PRODUCT_NOT_IN_NORM',
    ] as const)
      expect(INVENTORY_ERROR_CODES[code]).toBe(code);
  });
});

describe('service material norm set response', () => {
  const normSet = {
    serviceId: P1,
    version: 0,
    lines: [
      {
        productId: P2,
        productCode: 'CONS-1',
        productName: 'Serum',
        baseUnit: 'ml',
        productStatus: 'active',
        quantity: '5.000',
      },
    ],
  };
  it('accepts a database decimal and an empty first-write response', () => {
    expect(normSetSchema.parse(normSet)).toEqual(normSet);
    expect(normSetSchema.parse({ serviceId: P1, version: 0, lines: [] })).toEqual({
      serviceId: P1,
      version: 0,
      lines: [],
    });
  });
  it.each([
    { serviceId: 'bad' },
    { version: -1 },
    { version: 1.5 },
    { lines: [{ ...normSet.lines[0], productId: 'bad' }] },
    { lines: [{ ...normSet.lines[0], productCode: '' }] },
    { lines: [{ ...normSet.lines[0], baseUnit: '' }] },
    { lines: [{ ...normSet.lines[0], productStatus: 'deleted' }] },
    { lines: [{ ...normSet.lines[0], quantity: 5 }] },
  ])('rejects an invalid norm response %j', (patch) => {
    expect(normSetSchema.safeParse({ ...normSet, ...patch }).success).toBe(false);
  });
});

describe('appointment consumption options response', () => {
  const baseOptions = {
    appointmentId: P1,
    branchId: W1,
    serviceId: P2,
    status: 'checked_in',
    restrictedToNorm: true,
    norm: [],
    warehouses: [],
    lots: [],
  };

  it('strips surplus keys, including stock quantities in lots', () => {
    const lot = { warehouseId: W1, productId: P1, lotCode: 'L1', expiryDate: null };
    const options = {
      appointmentId: P1,
      branchId: W2,
      serviceId: P2,
      status: 'checked_in',
      restrictedToNorm: true,
      norm: [
        {
          productId: P1,
          productCode: 'P1',
          productName: 'Serum',
          baseUnit: 'ml',
          productStatus: 'active',
          quantity: '10.000',
          units: ['ml', 'box'],
        },
      ],
      warehouses: [{ id: W1, name: 'Branch stock', isDefault: true }],
      lots: [lot],
    };
    expect(
      consumptionOptionsSchema.parse({
        ...options,
        customerId: P2,
        lots: [{ ...lot, quantity: '99.000' }],
      }),
    ).toEqual(options);
  });

  it('preserves an optional extra material page', () => {
    const options = {
      ...baseOptions,
      extraMaterials: {
        items: [{ productId: P2, code: 'MAT-1', name: 'Extra material', baseUnit: 'ml' }],
        nextCursor: 'opaque-cursor',
      },
    };

    expect(consumptionOptionsSchema.parse(options)).toEqual(options);
  });

  it('rejects malformed extra material page payloads', () => {
    expect(
      consumptionOptionsSchema.safeParse({
        ...baseOptions,
        extraMaterials: {
          items: [{ productId: 'bad', code: '', name: 'Extra material', baseUnit: 'ml' }],
          nextCursor: 42,
        },
      }).success,
    ).toBe(false);
  });
});

describe('product responses', () => {
  const product = {
    id: P1,
    code: 'SR-01',
    name: 'Serum',
    category: null,
    kind: 'consumable',
    baseUnit: 'ml',
    units: [{ id: P2, name: 'ống', factor: '5.000000' }],
    imageUrl: null,
    hasImage: false,
    status: 'active',
    archivedAt: null,
    version: 1,
    createdAt: '2026-12-03T01:02:03.000Z',
    updatedAt: '2026-12-03T01:02:03.000Z',
  };
  it('accepts database decimal strings, nullable fields and cursor pages', () => {
    expect(productSchema.parse(product)).toEqual(product);
    expect(
      productSchema.safeParse({ ...product, status: 'archived', archivedAt: product.updatedAt })
        .success,
    ).toBe(true);
    expect(productPageSchema.parse({ items: [product], nextCursor: null }).items).toEqual([
      product,
    ]);
    expect(productPageSchema.safeParse({ items: [], nextCursor: 'cursor' }).success).toBe(true);
  });
  it.each([
    { id: 'bad' },
    { kind: 'other' },
    { status: 'deleted' },
    { version: 1.5 },
    { version: 0 },
    { archivedAt: 'yesterday' },
    { createdAt: '2026-12-03' },
    { updatedAt: null },
    { units: [{ id: P2, name: 'ống', factor: 5 }] },
    { units: [{ id: 'bad', name: 'ống', factor: '5.000000' }] },
    { units: [{ id: P2, name: 'ống', factor: '0' }] },
    { imageUrl: 'not a url' },
    { imageUrl: undefined },
    { hasImage: undefined },
    { hasImage: 'yes' },
  ])('rejects an invalid response %j', (patch) => {
    expect(productSchema.safeParse({ ...product, ...patch }).success).toBe(false);
  });
  it('accepts an image URL and never passes an image key through', () => {
    const withImage = { ...product, imageUrl: 'https://s3.test/a.png?sig=1', hasImage: true };
    expect(productSchema.parse(withImage)).toEqual(withImage);
    const parsed = productSchema.parse({ ...withImage, imageKey: 'tenants/x/portal/a.png' });
    expect(parsed).not.toHaveProperty('imageKey');
  });
  it('requires a nullable next cursor', () => {
    expect(productPageSchema.safeParse({ items: [] }).success).toBe(false);
    expect(productPageSchema.safeParse({ items: [], nextCursor: 1 }).success).toBe(false);
  });
});

describe('supplier contracts', () => {
  const supplier = {
    id: P1,
    name: 'Supplier',
    contactName: null,
    phoneE164: null,
    email: null,
    note: null,
    status: 'active',
    archivedAt: null,
    version: 1,
    createdAt: '2026-12-03T01:02:03.000Z',
    updatedAt: '2026-12-03T01:02:03.000Z',
  };
  it.each([
    ['+84901234567', true],
    ['0901234567', false],
    ['+01234567', false],
    ['+123456', false],
    ['+1234567890123456', false],
    ['+1234567', true],
    ['+123456789012345', true],
  ])('validates supplier phone %s -> %s', (phoneE164, accepted) => {
    expect(supplierCreateSchema.safeParse({ name: 'Supplier', phoneE164 }).success).toBe(accepted);
    expect(supplierUpdateSchema.safeParse({ expectedVersion: 1, phoneE164 }).success).toBe(
      accepted,
    );
  });
  it.each(['name', 'contactName', 'note'])(
    'rejects NUL in supplier %s before database storage',
    (field) => {
      const patch = { [field]: 'bad\u0000' };
      expect(supplierCreateSchema.safeParse({ name: 'Supplier', ...patch }).success).toBe(false);
      expect(supplierUpdateSchema.safeParse({ expectedVersion: 1, ...patch }).success).toBe(false);
      expect(supplierSchema.safeParse({ ...supplier, ...patch }).success).toBe(false);
    },
  );
  it('bounds text and email, rejects unknown keys and requires an update field', () => {
    expect(supplierCreateSchema.safeParse({ name: 'Supplier' }).success).toBe(true);
    for (const patch of [
      { name: '' },
      { name: 'x'.repeat(201) },
      { name: 'bad\u0000' },
      { contactName: '' },
      { contactName: 'x'.repeat(101) },
      { note: '' },
      { note: 'x'.repeat(1001) },
      { email: 'bad' },
      { email: `${'x'.repeat(64)}@${'a'.repeat(63)}.${'b'.repeat(63)}.example.com` },
      { status: 'archived' },
      { note: null },
    ])
      expect(
        supplierCreateSchema.safeParse({ name: 'Supplier', ...patch }).success,
        JSON.stringify(patch),
      ).toBe(false);
    expect(supplierUpdateSchema.safeParse({ expectedVersion: 1 }).success).toBe(false);
    expect(supplierUpdateSchema.safeParse({ expectedVersion: 0, name: 'X' }).success).toBe(false);
    expect(supplierUpdateSchema.safeParse({ expectedVersion: 1, status: 'archived' }).success).toBe(
      false,
    );
    expect(supplierUpdateSchema.safeParse({ expectedVersion: 1, name: null }).success).toBe(false);
    for (const field of ['contactName', 'phoneE164', 'email', 'note'])
      expect(supplierUpdateSchema.safeParse({ expectedVersion: 1, [field]: null }).success).toBe(
        true,
      );
  });
  it('returns full business contacts with nullable fields and UTC timestamps', () => {
    expect(supplierSchema.parse(supplier)).toEqual(supplier);
    const full = {
      ...supplier,
      contactName: 'Contact',
      phoneE164: '+84901234567',
      email: 'contact@example.com',
      note: 'Note',
    };
    expect(supplierPageSchema.parse({ items: [full], nextCursor: null }).items).toEqual([full]);
    for (const patch of [
      { name: null },
      { version: 0 },
      { status: 'deleted' },
      { createdAt: '2026-12-03' },
    ])
      expect(supplierSchema.safeParse({ ...supplier, ...patch }).success).toBe(false);
    expect(supplierPageSchema.safeParse({ items: [] }).success).toBe(false);
  });
});

describe('warehouse contracts', () => {
  it('requires branchId explicitly, including null for a central warehouse', () => {
    for (const branchId of [null, P1])
      expect(warehouseCreateSchema.safeParse({ name: 'Warehouse', branchId }).success).toBe(true);
    for (const body of [
      { name: 'Warehouse' },
      { name: 'Warehouse', branchId: 'bad' },
      { name: '', branchId: null },
      { name: 'x'.repeat(101), branchId: null },
      { name: 'Warehouse', branchId: null, isDefault: true },
    ])
      expect(warehouseCreateSchema.safeParse(body).success).toBe(false);
  });
  it('permits only a name and positive integer expectedVersion on update', () => {
    expect(warehouseUpdateSchema.parse({ name: 'Warehouse', expectedVersion: 1 })).toEqual({
      name: 'Warehouse',
      expectedVersion: 1,
    });
    for (const body of [
      { expectedVersion: 1 },
      { expectedVersion: 0, name: 'X' },
      { expectedVersion: 1.5, name: 'X' },
      { expectedVersion: 1, name: null },
      { expectedVersion: 1, name: 'X', branchId: null },
      { expectedVersion: 1, name: 'X', isDefault: true },
    ])
      expect(warehouseUpdateSchema.safeParse(body).success).toBe(false);
  });
  it('returns central and branch warehouses in cursor pages', () => {
    const warehouse = {
      id: W1,
      branchId: null,
      name: 'Warehouse',
      isDefault: false,
      status: 'active',
      archivedAt: null,
      version: 1,
      createdAt: '2026-12-03T01:02:03.000Z',
      updatedAt: '2026-12-03T01:02:03.000Z',
    };
    expect(warehouseSchema.parse(warehouse)).toEqual(warehouse);
    expect(
      warehousePageSchema.parse({
        items: [warehouse, { ...warehouse, id: W2, branchId: P1 }],
        nextCursor: 'cursor',
      }).items,
    ).toHaveLength(2);
    for (const patch of [
      { branchId: 'bad' },
      { isDefault: 'true' },
      { version: 0 },
      { status: 'deleted' },
      { archivedAt: 'yesterday' },
    ])
      expect(warehouseSchema.safeParse({ ...warehouse, ...patch }).success).toBe(false);
    expect(warehousePageSchema.safeParse({ items: [] }).success).toBe(false);
  });
});

describe('purchase order draft contracts', () => {
  const line = { productId: P1, enteredUnit: 'box', enteredQuantity: '2' };
  const body = { supplierId: P2, warehouseId: W1, lines: [line] };
  it('exposes the five purchase-order states and the 100-line cap', () => {
    expect(PURCHASE_ORDER_STATUSES).toEqual([
      'draft',
      'approved',
      'partially_received',
      'completed',
      'cancelled',
    ]);
    expect(PURCHASE_ORDER_LINES_MAX).toBe(100);
  });
  it('generates DH codes using the Vietnam calendar date', () => {
    expect(purchaseOrderCode(new Date('2026-12-02T17:30:00Z'), Uint8Array.of(0, 0, 0))).toBe(
      'DH-261203-AAAA',
    );
  });
  it.each([1, 100])('accepts %i distinct lines', (length) => {
    const lines = Array.from({ length }, (_, i) => ({
      ...line,
      productId: `0190a3c4-5b6d-7e8f-9a0b-${String(i).padStart(12, '0')}`,
    }));
    expect(purchaseOrderCreateSchema.safeParse({ ...body, lines }).success).toBe(true);
  });
  it.each([0, 101])('rejects %i lines', (length) => {
    const lines = Array.from({ length }, (_, i) => ({
      ...line,
      productId: `0190a3c4-5b6d-7e8f-9a0b-${String(i).padStart(12, '0')}`,
    }));
    expect(purchaseOrderCreateSchema.safeParse({ ...body, lines }).success).toBe(false);
  });
  it.each(['0', '-1', '1.0005'])('rejects quantity %s', (enteredQuantity) => {
    expect(
      purchaseOrderCreateSchema.safeParse({ ...body, lines: [{ ...line, enteredQuantity }] })
        .success,
    ).toBe(false);
  });
  it('bounds notes and decimal quantities and rejects duplicate products and unknown keys', () => {
    expect(
      purchaseOrderCreateSchema.safeParse({
        ...body,
        note: 'x'.repeat(1000),
        lines: [{ ...line, enteredQuantity: '99999999999.999' }],
      }).success,
    ).toBe(true);
    for (const patch of [
      { note: '' },
      { note: 'x'.repeat(1001) },
      { note: 'bad\u0000' },
      { extra: true },
      { lines: [{ ...line, extra: true }] },
      { lines: [line, { ...line, productId: P1.toUpperCase() }] },
    ])
      expect(purchaseOrderCreateSchema.safeParse({ ...body, ...patch }).success).toBe(false);
  });
  it('requires an editable field and keeps supplier and warehouse immutable', () => {
    expect(purchaseOrderUpdateSchema.parse({ expectedVersion: 1, note: null })).toEqual({
      expectedVersion: 1,
      note: null,
    });
    expect(purchaseOrderUpdateSchema.safeParse({ expectedVersion: 1, lines: [line] }).success).toBe(
      true,
    );
    for (const patch of [
      {},
      { note: undefined },
      { warehouseId: W2, note: 'x' },
      { supplierId: P2, note: 'x' },
      { expectedVersion: 0, note: 'x' },
      { lines: [] },
      { lines: [line, { ...line, productId: P1.toUpperCase() }] },
    ])
      expect(purchaseOrderUpdateSchema.safeParse({ expectedVersion: 1, ...patch }).success).toBe(
        false,
      );
  });
});

describe('purchase order transitions', () => {
  const cases = [
    ['draft', 'approve', 'approved'],
    ['draft', 'cancel', 'cancelled'],
    ['draft', 'close', undefined],
    ['approved', 'approve', undefined],
    ['approved', 'cancel', 'cancelled'],
    ['approved', 'close', 'completed'],
    ['partially_received', 'approve', undefined],
    ['partially_received', 'cancel', undefined],
    ['partially_received', 'close', 'completed'],
    ['completed', 'approve', undefined],
    ['completed', 'cancel', undefined],
    ['completed', 'close', undefined],
    ['cancelled', 'approve', undefined],
    ['cancelled', 'cancel', undefined],
    ['cancelled', 'close', undefined],
  ] as const;
  it.each(cases)('%s + %s -> %s', (from, action, expected) => {
    expect(purchaseOrderTransition(from, action)).toBe(expected);
  });
  it('requires an expected version to approve', () => {
    for (const body of [{}, { expectedVersion: 0 }, { expectedVersion: 1.5 }])
      expect(purchaseOrderApproveSchema.safeParse(body).success).toBe(false);
    expect(purchaseOrderApproveSchema.safeParse({ expectedVersion: 1 }).success).toBe(true);
  });
  it('validates a required reason and optional expected version for cancel and close', () => {
    expect(purchaseOrderReasonSchema.safeParse({ reason: '' }).success).toBe(false);
    expect(purchaseOrderReasonSchema.safeParse({ reason: 'x'.repeat(500) }).success).toBe(true);
    expect(purchaseOrderReasonSchema.safeParse({ reason: 'x'.repeat(501) }).success).toBe(false);
    expect(purchaseOrderReasonSchema.safeParse({ reason: 'valid', extra: true }).success).toBe(
      false,
    );
    expect(purchaseOrderReasonSchema.safeParse({ reason: 'valid' }).success).toBe(true);
    expect(
      purchaseOrderReasonSchema.safeParse({ reason: 'valid', expectedVersion: 1 }).success,
    ).toBe(true);
  });
});

describe('purchase order response contracts', () => {
  const order = {
    id: P1,
    tenantId: P2,
    code: 'DH-261203-AAAA',
    supplierId: P2,
    warehouseId: W1,
    status: 'draft',
    note: null,
    createdBy: P1,
    approvedBy: null,
    approvedAt: null,
    cancelledBy: null,
    cancelledAt: null,
    cancelReason: null,
    closedShort: false,
    closeReason: null,
    completedAt: null,
    version: 1,
    createdAt: '2026-12-03T01:02:03.000Z',
    updatedAt: '2026-12-03T01:02:03.000Z',
    lineCount: 1,
    lines: [
      {
        id: P2,
        lineNo: 1,
        productId: P1,
        orderedUnit: 'box',
        orderedUnitFactor: '10.000000',
        orderedEnteredQuantity: '2.000',
        orderedQuantity: '20.000',
        receivedQuantity: '0.000',
      },
    ],
  };
  it('preserves decimal strings and nullable metadata and omits lines from summaries', () => {
    expect(purchaseOrderSchema.parse(order)).toEqual(order);
    const page = purchaseOrderPageSchema.parse({ items: [order], nextCursor: null });
    expect(page.items[0]).not.toHaveProperty('lines');
    expect(page.items[0]).toMatchObject({ status: 'draft', lineCount: 1, completedAt: null });
    expect(purchaseOrderPageSchema.safeParse({ items: [] }).success).toBe(false);
  });
  it('accepts an order and summary with zero lines after SQL deletion', () => {
    const empty = { ...order, lineCount: 0, lines: [] };
    expect(purchaseOrderSchema.parse(empty)).toEqual(empty);
    expect(
      purchaseOrderPageSchema.parse({ items: [empty], nextCursor: null }).items[0],
    ).toMatchObject({ id: order.id, lineCount: 0 });
    expect(purchaseOrderSchema.safeParse({ ...empty, lineCount: -1 }).success).toBe(false);
  });
  it.each([
    { supplierId: 'bad' },
    { tenantId: 'bad' },
    { status: 'other' },
    { version: 0 },
    { approvedAt: '2026-12-03' },
    { cancelledAt: 'yesterday' },
    { completedAt: 'yesterday' },
    { lines: [{ ...order.lines[0], orderedQuantity: 20 }] },
    { lines: [{ ...order.lines[0], lineNo: 0 }] },
  ])('rejects malformed purchase-order responses %j', (patch) => {
    expect(purchaseOrderSchema.safeParse({ ...order, ...patch }).success).toBe(false);
  });
});

describe('purchase order receipt-lot contracts', () => {
  // Runtime lookup keeps the absent export an assertion failure in this tests-first slice.
  const schema = (name: 'purchaseOrderReceiptLotQuerySchema' | 'purchaseOrderReceiptLotSchema') => {
    const value: unknown = Reflect.get(inventory, name);
    expect(value, `${name} must be exported`).toBeDefined();
    expect(value).toMatchObject({ parse: expect.any(Function), safeParse: expect.any(Function) });
    return value as {
      parse: (input: unknown) => unknown;
      safeParse: (input: unknown) => { success: boolean };
    };
  };

  it.each([
    ['one character', 'L'],
    ['40 characters', 'L'.repeat(40)],
    ['40 Unicode code points', '😀'.repeat(40)],
    ['mixed case', 'Lot-aB'],
    ['different case', 'lot-Ab'],
    ['surrounding spaces', ' Lot-aB '],
    ['one space', ' '],
  ])('preserves exact lot text: %s', (_name, lotCode) => {
    const query = { productId: P1, lotCode };
    expect(schema('purchaseOrderReceiptLotQuerySchema').parse(query)).toEqual(query);
  });

  it.each([P1, P1.toUpperCase()])('accepts a product UUID %s', (productId) => {
    expect(
      schema('purchaseOrderReceiptLotQuerySchema').safeParse({ productId, lotCode: 'L' }).success,
    ).toBe(true);
  });

  it.each([
    ['missing query', undefined],
    ['null query', null],
    ['array query', [{ productId: P1, lotCode: 'L' }]],
    ['missing fields', {}],
    ['missing productId', { lotCode: 'L' }],
    ['missing lotCode', { productId: P1 }],
    ['malformed UUID', { productId: 'not-a-uuid', lotCode: 'L' }],
    ['null productId', { productId: null, lotCode: 'L' }],
    ['numeric productId', { productId: 1, lotCode: 'L' }],
    ['array productId', { productId: [P1], lotCode: 'L' }],
    ['empty lotCode', { productId: P1, lotCode: '' }],
    ['41 characters', { productId: P1, lotCode: 'L'.repeat(41) }],
    ['41 Unicode code points', { productId: P1, lotCode: '😀'.repeat(41) }],
    ['null lotCode', { productId: P1, lotCode: null }],
    ['numeric lotCode', { productId: P1, lotCode: 1 }],
    ['array lotCode', { productId: P1, lotCode: ['L'] }],
    ['NUL text', { productId: P1, lotCode: 'bad\u0000lot' }],
    ['unpaired high surrogate', { productId: P1, lotCode: '\ud800' }],
    ['unpaired low surrogate', { productId: P1, lotCode: '\udc00' }],
    ['warehouse input', { productId: P1, lotCode: 'L', warehouseId: W1 }],
    ['cursor input', { productId: P1, lotCode: 'L', cursor: 'next' }],
    ['prefix input', { productId: P1, lotCode: 'L', prefix: 'L' }],
    ['unknown key', { productId: P1, lotCode: 'L', extra: true }],
  ])('rejects an invalid receipt-lot query: %s', (_name, query) => {
    expect(schema('purchaseOrderReceiptLotQuerySchema').safeParse(query).success).toBe(false);
  });

  it.each([
    ['absent', { exists: false, expiryDate: null }],
    ['existing without expiry', { exists: true, expiryDate: null }],
    ['existing with expiry', { exists: true, expiryDate: '2027-02-28' }],
    ['existing with leap-day expiry', { exists: true, expiryDate: '2028-02-29' }],
  ])('accepts exactly the %s result', (_name, result) => {
    expect(schema('purchaseOrderReceiptLotSchema').parse(result)).toEqual(result);
  });

  it.each([
    ['missing result', undefined],
    ['null result', null],
    ['array result', [{ exists: false, expiryDate: null }]],
    ['missing fields', {}],
    ['missing exists', { expiryDate: null }],
    ['missing expiryDate', { exists: false }],
    ['existing without expiryDate field', { exists: true }],
    ['string exists', { exists: 'false', expiryDate: null }],
    ['numeric exists', { exists: 1, expiryDate: null }],
    ['null exists', { exists: null, expiryDate: null }],
    ['absent with expiry', { exists: false, expiryDate: '2027-02-28' }],
    ['empty expiry', { exists: true, expiryDate: '' }],
    ['impossible date', { exists: true, expiryDate: '2027-02-30' }],
    ['non-leap-day date', { exists: true, expiryDate: '2027-02-29' }],
    ['non-ISO date', { exists: true, expiryDate: '2027-2-8' }],
    ['timestamp expiry', { exists: true, expiryDate: '2027-02-28T00:00:00Z' }],
    ['numeric expiry', { exists: true, expiryDate: 20270228 }],
    ['array expiry', { exists: true, expiryDate: ['2027-02-28'] }],
    ['surplus quantity', { exists: true, expiryDate: null, quantity: '1.000' }],
    ['surplus product', { exists: true, expiryDate: null, productId: P1 }],
    ['surplus lot code', { exists: true, expiryDate: null, lotCode: 'L' }],
    ['unknown key', { exists: false, expiryDate: null, extra: true }],
  ])('rejects an invalid receipt-lot result: %s', (_name, result) => {
    expect(schema('purchaseOrderReceiptLotSchema').safeParse(result).success).toBe(false);
  });
});

describe('receipt lots and costs (S25-01b)', () => {
  it('formats the lot date part in Asia/Ho_Chi_Minh', () => {
    expect(lotDatePart(new Date('2026-12-18T17:00:00Z'))).toBe('261219');
    expect(lotDatePart(new Date('2026-12-18T16:59:59Z'))).toBe('261218');
  });

  const candidate = (overrides: Partial<LotCandidate> = {}): LotCandidate => ({
    lotCode: 'A1',
    supplierLotCode: 'A1',
    expiryDate: '2027-01-31',
    unitCostVnd: 1000,
    ...overrides,
  });
  const resolve = (
    lotCode: string | null,
    expiryDate: string | null,
    unitCostVnd: number | null,
    candidates: LotCandidate[],
    datePart = '261219',
  ) => resolveReceiptLot({ lotCode, expiryDate, unitCostVnd, candidates, datePart });

  it('creates a new explicit lot, merges equal expiry and cost, and splits otherwise', () => {
    // no candidate -> explicit new lot
    expect(resolve('A1', '2027-01-31', 1000, [])).toEqual({
      lotCode: 'A1',
      supplierLotCode: 'A1',
      created: true,
    });
    // same expiry and cost -> merge
    expect(resolve('A1', '2027-01-31', 1000, [candidate()])).toEqual({
      lotCode: 'A1',
      supplierLotCode: 'A1',
      created: false,
    });
    // other cost -> child #2
    expect(resolve('A1', '2027-01-31', 1200, [candidate()])).toEqual({
      lotCode: 'A1#2',
      supplierLotCode: 'A1',
      created: true,
    });
    // then other expiry -> child #3
    const twoLots = [candidate(), candidate({ lotCode: 'A1#2', unitCostVnd: 1200 })];
    expect(resolve('A1', '2027-02-01', 1000, twoLots)).toEqual({
      lotCode: 'A1#3',
      supplierLotCode: 'A1',
      created: true,
    });
    // values of #2 merge into #2 even when the input names the parent code
    expect(resolve('A1', '2027-01-31', 1200, twoLots)).toEqual({
      lotCode: 'A1#2',
      supplierLotCode: 'A1',
      created: false,
    });
  });

  it('treats null cost and null expiry as equal only to null', () => {
    expect(resolve('A1', '2027-01-31', null, [candidate()]).lotCode).toBe('A1#2');
    expect(resolve('A1', null, null, [candidate({ expiryDate: null, unitCostVnd: null })])).toEqual(
      {
        lotCode: 'A1',
        supplierLotCode: 'A1',
        created: false,
      },
    );
    expect(
      resolve('A1', '2027-01-31', null, [candidate({ expiryDate: null, unitCostVnd: null })]),
    ).toEqual({
      lotCode: 'A1#2',
      supplierLotCode: 'A1',
      created: true,
    });
  });

  it('keeps the user code as supplier code when merging a legacy lot without supplier code', () => {
    expect(resolve('A1', '2027-01-31', 1000, [candidate({ supplierLotCode: null })])).toEqual({
      lotCode: 'A1',
      supplierLotCode: 'A1',
      created: false,
    });
  });

  it('generates NB- codes per date and ignores other dates', () => {
    expect(resolve(null, null, null, [], '261219')).toEqual({
      lotCode: 'NB-261219-001',
      supplierLotCode: null,
      created: true,
    });
    const candidates = [
      candidate({ lotCode: 'NB-261219-001', supplierLotCode: null }),
      candidate({ lotCode: 'NB-261219-002', supplierLotCode: null }),
      candidate({ lotCode: 'NB-261219-003', supplierLotCode: null }),
      candidate({ lotCode: 'NB-261218-009', supplierLotCode: null }),
    ];
    expect(resolve(null, null, null, candidates, '261219')).toEqual({
      lotCode: 'NB-261219-004',
      supplierLotCode: null,
      created: true,
    });
  });

  it('rejects a child code longer than 40 characters', () => {
    const code = 'A'.repeat(40);
    expect(() =>
      resolve(code, '2027-01-31', 1200, [candidate({ lotCode: code, supplierLotCode: code })]),
    ).toThrow('LOT_CODE_TOO_LONG');
  });

  it('counts a legacy child candidate without a supplier code when picking the next suffix', () => {
    const orphan = candidate({ lotCode: 'A1#2', supplierLotCode: null });
    expect(resolve('A1', '2027-01-31', 1200, [orphan])).toEqual({
      lotCode: 'A1#3',
      supplierLotCode: 'A1',
      created: true,
    });
  });

  it('validates reserved lot codes, lengths, costs and expiry on receipts', () => {
    const line = { productId: P1, enteredUnit: 'ea', enteredQuantity: '1' };
    for (const lotCode of ['NB-1', 'nb-1', 'A#1']) {
      const result = stockReceiptBodySchema.safeParse({
        warehouseId: W1,
        lines: [{ ...line, lotCode }],
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues.some((issue) => issue.message === 'lot code reserved')).toBe(
        true,
      );
      expect(
        purchaseOrderReceiptBodySchema.safeParse({
          lines: [{ lineId: P1, enteredUnit: 'ea', enteredQuantity: '1', lotCode }],
        }).success,
      ).toBe(false);
    }
    const tooLong = stockReceiptBodySchema.safeParse({
      warehouseId: W1,
      lines: [{ ...line, lotCode: 'x'.repeat(41) }],
    });
    expect(tooLong.success).toBe(false);
    expect(tooLong.error?.issues.some((issue) => issue.message === 'lot code too long')).toBe(true);
    expect(
      stockReceiptBodySchema.safeParse({
        warehouseId: W1,
        lines: [{ ...line, lotCode: 'x'.repeat(40) }],
      }).success,
    ).toBe(true);
    expect(
      stockReceiptBodySchema.safeParse({
        warehouseId: W1,
        lines: [{ ...line, lotCode: 'x'.repeat(32) }],
      }).success,
    ).toBe(true);
    for (const unitCostVnd of [-1, 1.5, 2147483648]) {
      expect(
        stockReceiptBodySchema.safeParse({ warehouseId: W1, lines: [{ ...line, unitCostVnd }] })
          .success,
      ).toBe(false);
      expect(
        purchaseOrderReceiptBodySchema.safeParse({
          lines: [{ lineId: P1, enteredUnit: 'ea', enteredQuantity: '1', unitCostVnd }],
        }).success,
      ).toBe(false);
    }
    for (const unitCostVnd of [null, undefined, 0, 2147483647]) {
      expect(
        stockReceiptBodySchema.safeParse({ warehouseId: W1, lines: [{ ...line, unitCostVnd }] })
          .success,
      ).toBe(true);
    }
    // expiry without a lot code is accepted and left to lot code generation
    expect(
      stockReceiptBodySchema.safeParse({
        warehouseId: W1,
        lines: [{ ...line, expiryDate: '2027-02-28' }],
      }).success,
    ).toBe(true);
    expect(
      purchaseOrderReceiptBodySchema.safeParse({
        lines: [{ lineId: P1, enteredUnit: 'ea', enteredQuantity: '1', expiryDate: '2027-02-28' }],
      }).success,
    ).toBe(true);
    // non-receipt lines refuse unit cost
    expect(
      stockDocumentBodySchema.safeParse({
        warehouseId: W1,
        lines: [{ ...line, unitCostVnd: 1000 }],
      }).success,
    ).toBe(false);
    expect(
      stockTransferBodySchema.safeParse({
        warehouseId: W1,
        destWarehouseId: W2,
        lines: [{ ...line, unitCostVnd: 1000 }],
      }).success,
    ).toBe(false);
  });
});

describe('saleLineCostVnd (S25-03b)', () => {
  const costs = (entries: [string, string | null][]) => new Map(entries);
  const one = (quantity: string, cost: string | null) =>
    saleLineCostVnd([{ lotCode: 'L1', quantity }], costs([['L1', cost]]));

  it('multiplies quantity by the lot unit cost', () => {
    expect(one('2.000', '12000')).toBe(24000);
    expect(
      saleLineCostVnd(
        [
          { lotCode: 'L1', quantity: '1.000' },
          { lotCode: 'L2', quantity: '2.000' },
        ],
        costs([
          ['L1', '10000'],
          ['L2', '12500'],
        ]),
      ),
    ).toBe(35000);
    expect(one('3.000', '0')).toBe(0);
  });

  it('rounds half-up to whole VND at 3 quantity decimals', () => {
    expect(one('0.500', '1')).toBe(1);
    expect(one('0.499', '1')).toBe(0);
    expect(one('1.500', '3')).toBe(5);
  });

  it('is null when any lot has no known cost, or there are no lines', () => {
    expect(one('1.000', null)).toBeNull();
    expect(
      saleLineCostVnd([{ lotCode: 'L9', quantity: '1.000' }], costs([['L1', '5']])),
    ).toBeNull();
    expect(saleLineCostVnd([{ lotCode: '', quantity: '1.000' }], costs([['L1', '5']]))).toBeNull();
    expect(
      saleLineCostVnd(
        [
          { lotCode: 'L1', quantity: '1.000' },
          { lotCode: 'L2', quantity: '1.000' },
        ],
        costs([
          ['L1', '5'],
          ['L2', null],
        ]),
      ),
    ).toBeNull();
    expect(saleLineCostVnd([], costs([]))).toBeNull();
  });

  it('throws on a malformed quantity or unit cost', () => {
    expect(() => one('abc', '5')).toThrow('invalid quantity');
    expect(() => one('1.000', '-1')).toThrow('invalid unit cost');
  });
});

describe('product image contracts (S28-02a)', () => {
  const ok = { uploadKey: 'tenants/x/portal/uploads/y', expectedVersion: 1 };

  it('checks the associate body', () => {
    expect(inventory.productImageAssociateSchema.safeParse(ok).success).toBe(true);
    for (const body of [
      { ...ok, expectedVersion: 0 },
      { ...ok, expectedVersion: 1.5 },
      { ...ok, uploadKey: 'k'.repeat(201) },
      { ...ok, extra: 1 },
      { expectedVersion: 1 },
    ])
      expect(inventory.productImageAssociateSchema.safeParse(body).success).toBe(false);
  });

  it('checks the remove body', () => {
    expect(inventory.productImageRemoveSchema.safeParse({ expectedVersion: 2 }).success).toBe(true);
    for (const body of [{}, { expectedVersion: 0 }, { expectedVersion: 1, uploadKey: 'x' }])
      expect(inventory.productImageRemoveSchema.safeParse(body).success).toBe(false);
  });

  it('adds two distinct error codes', () => {
    expect(INVENTORY_ERROR_CODES.PRODUCT_IMAGE_INVALID).toBe('PRODUCT_IMAGE_INVALID');
    expect(INVENTORY_ERROR_CODES.PRODUCT_IMAGE_NOT_UPLOADED).toBe('PRODUCT_IMAGE_NOT_UPLOADED');
    const values = Object.values(INVENTORY_ERROR_CODES);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe('allocateSaleReturn (S33-03b)', () => {
  const lot = (lotCode: string, quantity: string) => ({ lotCode, quantity });
  const sold = [lot('L1', '2'), lot('L2', '1')];

  it.each([
    { name: 'the first lot sold', need: '1', lots: sold, lines: [lot('L1', '1.000')] },
    {
      name: 'every lot when all of it comes back',
      need: '3',
      lots: sold,
      lines: [lot('L1', '2.000'), lot('L2', '1.000')],
    },
    {
      name: 'the next lot when the first is used up',
      need: '1',
      lots: [lot('L1', '0'), lot('L2', '1')],
      lines: [lot('L2', '1.000')],
    },
    {
      name: 'the next lot when the first is below zero',
      need: '1',
      lots: [lot('L1', '-1.000'), lot('L2', '1')],
      lines: [lot('L2', '1.000')],
    },
    {
      name: 'fractions of two lots',
      need: '1',
      lots: [lot('L1', '0.500'), lot('L2', '0.500')],
      lines: [lot('L1', '0.500'), lot('L2', '0.500')],
    },
    {
      name: 'the lot without a code',
      need: '1',
      lots: [lot('', '1')],
      lines: [lot('', '1.000')],
    },
    {
      name: 'the given order, never sorted by code',
      need: '2',
      lots: [lot('L2', '1'), lot('L1', '2')],
      lines: [lot('L2', '1.000'), lot('L1', '1.000')],
    },
    {
      name: 'every lot, and reports what is left over',
      need: '4',
      lots: sold,
      lines: [lot('L1', '2.000'), lot('L2', '1.000')],
      shortage: '1.000',
    },
    { name: 'nothing without lots', need: '1', lots: [], lines: [], shortage: '1.000' },
  ])('gives back to $name', ({ need, lots, lines, shortage = null }) => {
    const before = structuredClone(lots);
    expect(allocateSaleReturn(need, lots)).toEqual({ lines, shortage });
    expect(lots).toEqual(before);
  });

  it.each(['0', '0.000', '-1', 'abc', '', '1.0001'])('refuses the quantity %j', (need) => {
    expect(() => allocateSaleReturn(need, sold)).toThrow('invalid quantity');
  });

  it('refuses a malformed lot quantity', () => {
    expect(() => allocateSaleReturn('1', [lot('L1', 'abc')])).toThrow('invalid quantity');
  });
});
