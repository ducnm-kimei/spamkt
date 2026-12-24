import { describe, expect, it } from 'vitest';
import {
  BILLING_REASON_MAX,
  CUSTOMER_BALANCE_ERROR_CODES,
  CUSTOMER_ORDER_ERROR_CODES,
  CUSTOMER_ORDER_ITEM_KINDS,
  CUSTOMER_PAYMENT_ERROR_CODES,
  CUSTOMER_GRANT_CLOSE_REASONS,
  CUSTOMER_GRANT_SOURCES,
  CUSTOMER_LEDGER_KINDS,
  CUSTOMER_LEDGER_METHODS,
  CUSTOMER_PAYMENT_KINDS,
  CUSTOMER_PAYMENT_RECORD_METHODS,
  CUSTOMER_RETURN_HANDLINGS,
  MAX_PAYMENT_VND,
  MAX_UNIT_PRICE_VND,
  ORDER_ITEMS_MAX,
  ORDER_ITEM_QUANTITY_MAX,
  ORDER_PAGE_DEFAULT,
  ORDER_IDEMPOTENCY_KEY_PATTERN,
  ORDER_PAGE_MAX,
  ORDER_RETURN_LINES_MAX,
  adjustCustomerBalanceBodySchema,
  balanceAdjustmentSchema,
  billingReasonSchema,
  branchOrderListQuerySchema,
  branchOrderSchema,
  cancelCustomerOrderBodySchema,
  createCustomerOrderBodySchema,
  createOrderReturnBodySchema,
  availableCreditVnd,
  billingGrantSchema,
  billingSummarySchema,
  recordedCustomerPaymentSchema,
  customerDebt,
  customerPaymentListSchema,
  customerPaymentSchema,
  debtSummarySchema,
  customerOrderListQuerySchema,
  debtFromTotals,
  lineTotalVnd,
  netCollectedVnd,
  orderItemsSchema,
  customerOrderItemSchema,
  orderPaidVnd,
  orderReturnListSchema,
  orderReturnSchema,
  orderShortageDetailsSchema,
  orderTotalVnd,
  paymentAmountSchema,
  periodRevenueVnd,
  recordCustomerPaymentBodySchema,
  reversalRefusal,
  reverseCustomerPaymentBodySchema,
  vndFromText,
  voidBalanceAdjustmentBodySchema,
} from './customer-billing.ts';

const SERVICE_ID = 'a1111111-1111-4111-8111-111111111111';
const PACKAGE_ID = 'b2222222-2222-4222-8222-222222222222';
const PRODUCT_ID = 'd4444444-4444-4444-8444-444444444444';
const PRODUCT_ID_2 = 'e5555555-5555-4555-8555-555555555555';
const BRANCH_ID = 'c3333333-3333-4333-8333-333333333333';

const serviceItem = (unitPriceVnd: number) => ({
  kind: 'service' as const,
  serviceId: SERVICE_ID,
  unitPriceVnd,
});
const packageItem = (unitPriceVnd: number) => ({
  kind: 'package' as const,
  customerPackageId: PACKAGE_ID,
  unitPriceVnd,
});
const productItem = (quantity: unknown, unitPriceVnd = 1000, productId = PRODUCT_ID) => ({
  kind: 'product' as const,
  productId,
  quantity,
  unitPriceVnd,
});
const serviceItems = (count: number) => Array.from({ length: count }, () => serviceItem(100_000));
const activeOrder = (unitPriceVnd: number) => ({
  status: 'active' as const,
  items: [serviceItem(unitPriceVnd)],
});
const payment = (amountVnd: number) => ({ kind: 'payment' as const, amountVnd });
const reversal = (amountVnd: number) => ({ kind: 'reversal' as const, amountVnd });

describe('orderItemsSchema', () => {
  it.each([
    { lines: 0, ok: false },
    { lines: 1, ok: true },
    { lines: ORDER_ITEMS_MAX, ok: true },
    { lines: ORDER_ITEMS_MAX + 1, ok: false },
  ])('$lines lines -> $ok', ({ lines, ok }) => {
    expect(orderItemsSchema.safeParse(serviceItems(lines)).success).toBe(ok);
  });

  it.each([
    { price: 0, ok: true },
    { price: -1, ok: false },
    { price: 1.5, ok: false },
    { price: MAX_UNIT_PRICE_VND, ok: true },
    { price: MAX_UNIT_PRICE_VND + 1, ok: false },
  ])('unit price $price -> $ok', ({ price, ok }) => {
    expect(orderItemsSchema.safeParse([serviceItem(price)]).success).toBe(ok);
  });

  it.each([
    { name: 'service line without serviceId', line: { kind: 'service', unitPriceVnd: 1000 } },
    {
      name: 'service line with customerPackageId',
      line: {
        kind: 'service',
        serviceId: SERVICE_ID,
        customerPackageId: PACKAGE_ID,
        unitPriceVnd: 1000,
      },
    },
    { name: 'unknown kind', line: { kind: 'gift', serviceId: SERVICE_ID, unitPriceVnd: 1000 } },
    {
      name: 'extra key',
      line: { kind: 'service', serviceId: SERVICE_ID, unitPriceVnd: 1000, note: 'x' },
    },
  ])('refuses $name', ({ line }) => {
    expect(orderItemsSchema.safeParse([line]).success).toBe(false);
  });

  it('accepts a package line with customerPackageId and lowercases uuids', () => {
    const parsed = orderItemsSchema.parse([
      packageItem(500_000),
      { kind: 'service', serviceId: SERVICE_ID.toUpperCase(), unitPriceVnd: 1000 },
    ]);
    expect(parsed).toEqual([
      { kind: 'package', customerPackageId: PACKAGE_ID, unitPriceVnd: 500_000 },
      { kind: 'service', serviceId: SERVICE_ID, unitPriceVnd: 1000 },
    ]);
  });
});

describe('order item kinds and quantity bound (S25-02a)', () => {
  it('lists service, package, product and voucher kinds', () => {
    expect([...CUSTOMER_ORDER_ITEM_KINDS]).toEqual(['service', 'package', 'product', 'voucher']);
  });

  it('caps a product line quantity at 999', () => {
    expect(ORDER_ITEM_QUANTITY_MAX).toBe(999);
  });
});

describe('product order lines (S25-02c)', () => {
  it.each([
    { quantity: 1, ok: true },
    { quantity: 999, ok: true },
    { quantity: 0, ok: false },
    { quantity: 1000, ok: false },
    { quantity: 1.5, ok: false },
    { quantity: undefined, ok: false },
  ])('quantity $quantity -> accepted $ok', ({ quantity, ok }) => {
    expect(orderItemsSchema.safeParse([productItem(quantity)]).success).toBe(ok);
  });

  it.each([
    {
      name: 'price 1073741824 x 2 above the maximum',
      price: 1_073_741_824,
      quantity: 2,
      ok: false,
    },
    { name: 'price max x 1', price: MAX_UNIT_PRICE_VND, quantity: 1, ok: true },
    { name: 'price 1073741823 x 2', price: 1_073_741_823, quantity: 2, ok: true },
  ])('line total: $name', ({ price, quantity, ok }) => {
    expect(orderItemsSchema.safeParse([productItem(quantity, price)]).success).toBe(ok);
  });

  it('refuses quantity on a service or package line', () => {
    expect(orderItemsSchema.safeParse([{ ...serviceItem(1000), quantity: 1 }]).success).toBe(false);
    expect(orderItemsSchema.safeParse([{ ...packageItem(1000), quantity: 1 }]).success).toBe(false);
  });

  it('refuses a product line without productId and a duplicate productId', () => {
    expect(
      orderItemsSchema.safeParse([{ kind: 'product', quantity: 1, unitPriceVnd: 1000 }]).success,
    ).toBe(false);
    expect(orderItemsSchema.safeParse([productItem(1), productItem(2)]).success).toBe(false);
  });

  it('accepts two different products next to a service and lowercases the product id', () => {
    const parsed = orderItemsSchema.parse([
      serviceItem(300_000),
      productItem(2, 150_000, PRODUCT_ID.toUpperCase()),
      productItem(1, 5000, PRODUCT_ID_2),
    ]);
    expect(parsed[1]).toEqual(productItem(2, 150_000));
    expect(parsed).toHaveLength(3);
  });
});

describe('CUSTOMER_ORDER_ERROR_CODES and paging', () => {
  it('uses each key as its own code and exposes order page bounds', () => {
    expect(CUSTOMER_ORDER_ERROR_CODES).toEqual({
      BRANCH_UNAVAILABLE: 'BRANCH_UNAVAILABLE',
      ORDER_SERVICE_UNAVAILABLE: 'ORDER_SERVICE_UNAVAILABLE',
      ORDER_CUSTOMER_MISMATCH: 'ORDER_CUSTOMER_MISMATCH',
      ORDER_NOT_EDITABLE: 'ORDER_NOT_EDITABLE',
      ORDER_PACKAGE_UNAVAILABLE: 'ORDER_PACKAGE_UNAVAILABLE',
      ORDER_PACKAGE_ALREADY_SOLD: 'ORDER_PACKAGE_ALREADY_SOLD',
      ORDER_PRODUCT_UNAVAILABLE: 'ORDER_PRODUCT_UNAVAILABLE',
      ORDER_WAREHOUSE_REQUIRED: 'ORDER_WAREHOUSE_REQUIRED',
      ORDER_WAREHOUSE_UNAVAILABLE: 'ORDER_WAREHOUSE_UNAVAILABLE',
      ORDER_INSUFFICIENT_STOCK: 'ORDER_INSUFFICIENT_STOCK',
      ORDER_TOO_MANY_LOTS: 'ORDER_TOO_MANY_LOTS',
      ORDER_VOUCHER_UNAVAILABLE: 'ORDER_VOUCHER_UNAVAILABLE',
      ORDER_VOUCHER_PRICE_CHANGED: 'ORDER_VOUCHER_PRICE_CHANGED',
      ORDER_VOUCHER_MIXED: 'ORDER_VOUCHER_MIXED',
      VOUCHER_IN_USE: 'VOUCHER_IN_USE',
      VOUCHER_VOIDED: 'VOUCHER_VOIDED',
      VOUCHER_EXPIRED: 'VOUCHER_EXPIRED',
      ORDER_RETURN_UNPAID: 'ORDER_RETURN_UNPAID',
      RETURN_ITEM_NOT_FOUND: 'RETURN_ITEM_NOT_FOUND',
      RETURN_ITEM_NOT_RETURNABLE: 'RETURN_ITEM_NOT_RETURNABLE',
      RETURN_HANDLING_INVALID: 'RETURN_HANDLING_INVALID',
      RETURN_QUANTITY_EXCEEDED: 'RETURN_QUANTITY_EXCEEDED',
    });
    expect(Object.keys(CUSTOMER_ORDER_ERROR_CODES)).toHaveLength(22);
    expect(ORDER_PAGE_DEFAULT).toBe(30);
    expect(ORDER_PAGE_MAX).toBe(50);
  });
});

describe('createCustomerOrderBodySchema', () => {
  const createBody = (lines: number, unitPriceVnd = 100_000) => ({
    branchId: BRANCH_ID,
    items: serviceItems(lines).map((line) => ({ ...line, unitPriceVnd })),
  });

  it.each([
    { name: '1 line at 0 VND', lines: 1, price: 0, ok: true },
    {
      name: '20 lines at max price',
      lines: ORDER_ITEMS_MAX,
      price: MAX_UNIT_PRICE_VND,
      ok: true,
    },
    { name: '0 lines', lines: 0, price: 1_000, ok: false },
    { name: '21 lines', lines: ORDER_ITEMS_MAX + 1, price: 1_000, ok: false },
  ])('$name -> $ok', ({ lines, price, ok }) => {
    expect(createCustomerOrderBodySchema.safeParse(createBody(lines, price)).success).toBe(ok);
  });

  it.each([
    { name: 'negative price', price: -1 },
    { name: 'fractional price', price: 1.5 },
    { name: 'price above int32', price: MAX_UNIT_PRICE_VND + 1 },
  ])('rejects $name', ({ price }) => {
    expect(createCustomerOrderBodySchema.safeParse(createBody(1, price)).success).toBe(false);
  });

  it('rejects an extra key and a malformed branchId, and lowercases uuid fields', () => {
    expect(createCustomerOrderBodySchema.safeParse({ ...createBody(1), extra: true }).success).toBe(
      false,
    );
    expect(
      createCustomerOrderBodySchema.safeParse({ ...createBody(1), branchId: 'bad' }).success,
    ).toBe(false);
    const parsed = createCustomerOrderBodySchema.parse({
      branchId: BRANCH_ID.toUpperCase(),
      items: [{ kind: 'service', serviceId: SERVICE_ID.toUpperCase(), unitPriceVnd: 0 }],
    });
    expect(parsed.branchId).toBe(BRANCH_ID);
    expect(parsed.items[0]).toEqual({ kind: 'service', serviceId: SERVICE_ID, unitPriceVnd: 0 });
  });
});

describe('createCustomerOrderBodySchema warehouseId (S25-03a)', () => {
  const WAREHOUSE_ID = 'f6666666-6666-4666-8666-666666666666';
  const withProduct = {
    branchId: BRANCH_ID,
    items: [serviceItem(1000), productItem(1)],
  };

  it('rejects a warehouse when the order has only service and package lines', () => {
    expect(
      createCustomerOrderBodySchema.safeParse({
        branchId: BRANCH_ID,
        items: [serviceItem(1000), packageItem(2000)],
        warehouseId: WAREHOUSE_ID,
      }).success,
    ).toBe(false);
  });

  it('accepts a warehouse next to a product line and lowercases it', () => {
    const parsed = createCustomerOrderBodySchema.parse({
      ...withProduct,
      warehouseId: WAREHOUSE_ID.toUpperCase(),
    });
    expect(parsed.warehouseId).toBe(WAREHOUSE_ID);
  });

  it('keeps the warehouse optional and rejects a malformed one', () => {
    expect(createCustomerOrderBodySchema.safeParse(withProduct).success).toBe(true);
    expect(
      createCustomerOrderBodySchema.safeParse({ ...withProduct, warehouseId: 'bad' }).success,
    ).toBe(false);
  });
});

describe('createOrderReturnBodySchema (S33-03c)', () => {
  const ITEM_ID = 'f7777777-7777-4777-8777-777777777777';
  const returnLine = (over: Record<string, unknown> = {}) => ({
    orderItemId: ITEM_ID,
    quantity: 1,
    valueVnd: 120_000,
    handling: 'restock',
    ...over,
  });
  const body = (lines: unknown[], over: Record<string, unknown> = {}) => ({
    reason: 'Khách đổi ý',
    lines,
    ...over,
  });
  const accepts = (input: unknown) => createOrderReturnBodySchema.safeParse(input).success;

  it('takes 1 to 40 lines, twice the lines of an order', () => {
    expect(ORDER_RETURN_LINES_MAX).toBe(40);
    const lines = (n: number) => Array.from({ length: n }, () => returnLine());
    expect([0, 1, 40, 41].map((n) => accepts(body(lines(n))))).toEqual([false, true, true, false]);
  });

  it.each([
    { name: 'quantity 0', over: { quantity: 0 }, ok: false },
    { name: 'quantity 999', over: { quantity: 999 }, ok: true },
    { name: 'quantity 1000', over: { quantity: 1000 }, ok: false },
    { name: 'quantity 1.5', over: { quantity: 1.5 }, ok: false },
    { name: 'value -1', over: { valueVnd: -1 }, ok: false },
    { name: 'value 0', over: { valueVnd: 0 }, ok: true },
    { name: 'the maximum value', over: { valueVnd: MAX_UNIT_PRICE_VND }, ok: true },
    { name: 'above the maximum value', over: { valueVnd: MAX_UNIT_PRICE_VND + 1 }, ok: false },
    { name: 'discard', over: { handling: 'discard' }, ok: true },
    { name: 'an unknown handling', over: { handling: 'resell' }, ok: false },
    { name: 'a malformed item id', over: { orderItemId: 'bad' }, ok: false },
    { name: 'an unknown line field', over: { unitPriceVnd: 1 }, ok: false },
  ])('$name -> $ok', ({ over, ok }) => {
    expect(accepts(body([returnLine(over)]))).toBe(ok);
  });

  it('rejects a blank or missing reason and an unknown field', () => {
    expect(accepts(body([returnLine()], { reason: '   ' }))).toBe(false);
    expect(accepts({ lines: [returnLine()] })).toBe(false);
    expect(accepts(body([returnLine()], { branchId: BRANCH_ID }))).toBe(false);
  });

  it('turns a missing handling into null, trims the reason and lower-cases the id', () => {
    const bare = { orderItemId: ITEM_ID.toUpperCase(), quantity: 1, valueVnd: 120_000 };
    expect(
      createOrderReturnBodySchema.parse(
        body([bare, returnLine({ handling: null })], { reason: ' Lỗi ' }),
      ),
    ).toEqual({
      reason: 'Lỗi',
      lines: [returnLine({ handling: null }), returnLine({ handling: null })],
    });
  });
});

describe('orderReturnSchema (S33-03c)', () => {
  const answer = {
    orderId: BRANCH_ID,
    totalValueVnd: 0,
    lines: [
      {
        id: SERVICE_ID,
        lineNo: 1,
        orderItemId: PRODUCT_ID,
        quantity: 1,
        valueVnd: 0,
        handling: null,
        grantId: null,
      },
    ],
  };

  it('has no room for the reason or a cost', () => {
    expect(orderReturnSchema.parse(answer)).toEqual(answer);
    expect(orderReturnSchema.safeParse({ ...answer, reason: 'x' }).success).toBe(false);
    const costed = { ...answer, lines: [{ ...answer.lines[0], costTotalVnd: 1 }] };
    expect(orderReturnSchema.safeParse(costed).success).toBe(false);
  });
});

describe('orderReturnListSchema (S33-05a)', () => {
  const entry = {
    id: SERVICE_ID,
    orderItemId: PRODUCT_ID,
    quantity: 1,
    valueVnd: 0,
    handling: 'restock',
    reason: 'Khách đổi ý',
    actorName: 'Lan',
    createdAt: '2026-12-24T03:00:00.000000Z',
  };
  const list = {
    returned: [{ orderItemId: PRODUCT_ID, quantity: 2 }],
    cancelBlockedBy: 'returned',
    items: [entry],
    nextCursor: null,
  };
  const ok = (value: unknown) => orderReturnListSchema.safeParse(value).success;

  it.each<[string, object]>([
    ['a returned order', {}],
    ['nothing returned', { returned: [], cancelBlockedBy: null, items: [] }],
    ['an open conversion', { returned: [], cancelBlockedBy: 'converted', items: [] }],
    ['a service line', { items: [{ ...entry, handling: null }] }],
    ['an unknown actor', { items: [{ ...entry, actorName: null }] }],
    ['a next page', { nextCursor: 'abc' }],
  ])('takes %s', (_name, over) => {
    const value = { ...list, ...over };
    expect(orderReturnListSchema.parse(value)).toEqual(value);
  });

  it.each<[string, object]>([
    ['quantity 0', { quantity: 0 }],
    ['a negative value', { valueVnd: -1 }],
    ['an unknown handling', { handling: 'burn' }],
    ['the grant id', { grantId: SERVICE_ID }],
    ['a unit cost', { unitCostVnd: 1 }],
  ])('refuses an entry with %s', (_name, over) => {
    expect(ok({ ...list, items: [{ ...entry, ...over }] })).toBe(false);
  });

  it.each<[string, object]>([
    ['no returned', { returned: undefined }],
    ['a returned quantity of 0', { returned: [{ orderItemId: PRODUCT_ID, quantity: 0 }] }],
    ['an unknown cancelBlockedBy', { cancelBlockedBy: 'paid' }],
    ['no cancelBlockedBy', { cancelBlockedBy: undefined }],
    ['an unknown key', { totalValueVnd: 0 }],
  ])('refuses a list with %s', (_name, over) => {
    expect(ok({ ...list, ...over })).toBe(false);
  });
});

describe('ORDER_IDEMPOTENCY_KEY_PATTERN', () => {
  it.each([
    { name: '1 printable character', key: 'a', ok: true },
    { name: '100 printable characters', key: 'k'.repeat(100), ok: true },
    { name: 'uuid with dashes', key: 'f6666666-6666-4666-8666-666666666666', ok: true },
    { name: 'empty', key: '', ok: false },
    { name: '101 characters', key: 'k'.repeat(101), ok: false },
    { name: 'a space', key: 'a b', ok: false },
    { name: 'a control character', key: 'a\u0007', ok: false },
    { name: 'a non-ASCII character', key: 'caf\u00e9', ok: false },
  ])('$name -> $ok', ({ key, ok }) => {
    expect(ORDER_IDEMPOTENCY_KEY_PATTERN.test(key)).toBe(ok);
  });
});

describe('orderShortageDetailsSchema', () => {
  const PRODUCT = 'd4444444-4444-4444-8444-444444444444';
  const WAREHOUSE = 'f6666666-6666-4666-8666-666666666666';
  const sample = {
    shortages: [
      {
        productId: PRODUCT,
        requested: 5,
        available: '2',
        otherWarehouses: [
          {
            warehouseId: WAREHOUSE,
            name: 'Kho B',
            branchId: BRANCH_ID,
            available: '10',
          },
        ],
      },
    ],
  };

  it('parses a valid sample', () => {
    expect(orderShortageDetailsSchema.parse(sample)).toEqual(sample);
  });

  it('rejects an empty shortage list and an extra key', () => {
    expect(orderShortageDetailsSchema.safeParse({ shortages: [] }).success).toBe(false);
    expect(orderShortageDetailsSchema.safeParse({ ...sample, extra: 1 }).success).toBe(false);
    expect(
      orderShortageDetailsSchema.safeParse({
        shortages: [{ ...sample.shortages[0], extra: 1 }],
      }).success,
    ).toBe(false);
  });

  it('rejects a requested quantity outside 1..999', () => {
    expect(
      orderShortageDetailsSchema.safeParse({
        shortages: [{ ...sample.shortages[0], requested: 0 }],
      }).success,
    ).toBe(false);
    expect(
      orderShortageDetailsSchema.safeParse({
        shortages: [{ ...sample.shortages[0], requested: ORDER_ITEM_QUANTITY_MAX + 1 }],
      }).success,
    ).toBe(false);
  });
});

describe('cancelCustomerOrderBodySchema', () => {
  it.each([
    { name: '300 characters', body: { reason: 'a'.repeat(BILLING_REASON_MAX) }, ok: true },
    { name: 'reversePayments true', body: { reason: 'ok', reversePayments: true }, ok: true },
    { name: 'reversePayments false', body: { reason: 'ok', reversePayments: false }, ok: true },
    { name: 'blank reason', body: { reason: '   ' }, ok: false },
    { name: '301 characters', body: { reason: 'a'.repeat(BILLING_REASON_MAX + 1) }, ok: false },
    { name: 'NUL in reason', body: { reason: 'a\u0000b' }, ok: false },
    { name: 'reversePayments string', body: { reason: 'ok', reversePayments: 'true' }, ok: false },
    { name: 'reversePayments null', body: { reason: 'ok', reversePayments: null }, ok: false },
    { name: 'extra key', body: { reason: 'ok', extra: true }, ok: false },
    { name: 'missing reason', body: {}, ok: false },
  ])('$name -> $ok', ({ body, ok }) => {
    expect(cancelCustomerOrderBodySchema.safeParse(body).success).toBe(ok);
  });
});

describe('customerOrderListQuerySchema', () => {
  it('defaults to the order page size and coerces a numeric string limit', () => {
    const parsed = customerOrderListQuerySchema.parse({});
    expect(parsed.limit).toBe(ORDER_PAGE_DEFAULT);
    expect(parsed.cursor).toBeUndefined();
    expect(customerOrderListQuerySchema.parse({ limit: String(ORDER_PAGE_MAX) }).limit).toBe(
      ORDER_PAGE_MAX,
    );
    expect(customerOrderListQuerySchema.parse({ cursor: 'abc', limit: '1' })).toEqual({
      cursor: 'abc',
      limit: 1,
    });
  });

  it.each([
    { name: 'zero', query: { limit: 0 } },
    { name: 'above the max', query: { limit: ORDER_PAGE_MAX + 1 } },
    { name: 'non-numeric', query: { limit: 'x' } },
    { name: 'array', query: { limit: ['1', '2'] } },
    { name: 'extra key', query: { limit: 10, extra: true } },
    { name: 'cursor above 200 characters', query: { cursor: 'a'.repeat(201) } },
  ])('rejects $name', ({ query }) => {
    expect(customerOrderListQuerySchema.safeParse(query).success).toBe(false);
  });
});

describe('paymentAmountSchema', () => {
  it.each([
    { amount: 0, ok: false },
    { amount: 1, ok: true },
    { amount: MAX_PAYMENT_VND, ok: true },
    { amount: MAX_PAYMENT_VND + 1, ok: false },
  ])('$amount -> $ok', ({ amount, ok }) => {
    expect(paymentAmountSchema.safeParse(amount).success).toBe(ok);
  });
});

describe('CUSTOMER_PAYMENT_ERROR_CODES', () => {
  it('exposes the payment refusal codes', () => {
    expect(CUSTOMER_PAYMENT_ERROR_CODES).toEqual({
      PAYMENT_ALREADY_REVERSED: 'PAYMENT_ALREADY_REVERSED',
      PAYMENT_NOT_REVERSIBLE: 'PAYMENT_NOT_REVERSIBLE',
      PAYMENT_CREDIT_IN_USE: 'PAYMENT_CREDIT_IN_USE',
      CREDIT_INSUFFICIENT: 'CREDIT_INSUFFICIENT',
      CREDIT_EXCEEDS_REMAINING: 'CREDIT_EXCEEDS_REMAINING',
      VOUCHER_IN_USE: 'VOUCHER_IN_USE',
      VOUCHER_VOIDED: 'VOUCHER_VOIDED',
      VOUCHER_EXPIRED: 'VOUCHER_EXPIRED',
    });
  });
});

describe('recordCustomerPaymentBodySchema', () => {
  const body = (overrides: Record<string, unknown> = {}) => ({
    branchId: BRANCH_ID,
    amountVnd: 100_000,
    method: 'cash',
    ...overrides,
  });

  it.each([
    { name: '1 VND', amountVnd: 1, ok: true },
    { name: 'MAX_PAYMENT_VND', amountVnd: MAX_PAYMENT_VND, ok: true },
    { name: '0 VND', amountVnd: 0, ok: false },
    { name: '-1 VND', amountVnd: -1, ok: false },
    { name: '1.5 VND', amountVnd: 1.5, ok: false },
    { name: 'string "100"', amountVnd: '100', ok: false },
    { name: 'MAX_PAYMENT_VND + 1', amountVnd: MAX_PAYMENT_VND + 1, ok: false },
  ])('amountVnd $name -> $ok', ({ amountVnd, ok }) => {
    expect(recordCustomerPaymentBodySchema.safeParse(body({ amountVnd })).success).toBe(ok);
  });

  it.each([
    { name: 'unknown method momo', patch: { method: 'momo' } },
    { name: 'extra key', patch: { extra: true } },
    { name: 'malformed branchId', patch: { branchId: 'bad' } },
    { name: 'malformed orderId', patch: { orderId: 'bad' } },
  ])('rejects $name', ({ patch }) => {
    expect(recordCustomerPaymentBodySchema.safeParse(body(patch)).success).toBe(false);
  });

  it('rejects a missing branchId', () => {
    expect(
      recordCustomerPaymentBodySchema.safeParse({ amountVnd: 100_000, method: 'cash' }).success,
    ).toBe(false);
  });

  it('accepts omitted, null and UUID orderId and lowercases uuids', () => {
    expect(recordCustomerPaymentBodySchema.safeParse(body()).success).toBe(true);
    expect(recordCustomerPaymentBodySchema.safeParse(body({ orderId: null })).success).toBe(true);
    const parsed = recordCustomerPaymentBodySchema.parse({
      ...body(),
      branchId: BRANCH_ID.toUpperCase(),
      orderId: SERVICE_ID.toUpperCase(),
    });
    expect(parsed.branchId).toBe(BRANCH_ID);
    expect(parsed.orderId).toBe(SERVICE_ID);
  });

  it('accepts method credit only with an order', () => {
    expect(recordCustomerPaymentBodySchema.safeParse(body({ method: 'credit' })).success).toBe(
      false,
    );
    expect(
      recordCustomerPaymentBodySchema.safeParse(body({ method: 'credit', orderId: null })).success,
    ).toBe(false);
    expect(
      recordCustomerPaymentBodySchema.safeParse(body({ method: 'credit', orderId: SERVICE_ID }))
        .success,
    ).toBe(true);
  });
});

describe('reverseCustomerPaymentBodySchema', () => {
  it.each([
    { name: 'blank reason', reason: '   ', ok: false },
    { name: '301 characters', reason: 'a'.repeat(BILLING_REASON_MAX + 1), ok: false },
    { name: '300 characters', reason: 'a'.repeat(BILLING_REASON_MAX), ok: true },
  ])('$name -> $ok', ({ reason, ok }) => {
    expect(reverseCustomerPaymentBodySchema.safeParse({ reason }).success).toBe(ok);
  });

  it('rejects an extra key', () => {
    expect(reverseCustomerPaymentBodySchema.safeParse({ reason: 'ok', extra: true }).success).toBe(
      false,
    );
  });
});

describe('billingReasonSchema', () => {
  it.each([
    { name: 'blank', reason: '   ', ok: false },
    { name: '300 chars', reason: 'a'.repeat(BILLING_REASON_MAX), ok: true },
    { name: '301 chars', reason: 'a'.repeat(BILLING_REASON_MAX + 1), ok: false },
  ])('$name -> $ok', ({ reason, ok }) => {
    expect(billingReasonSchema.safeParse(reason).success).toBe(ok);
  });

  it('trims and counts code points', () => {
    expect(billingReasonSchema.parse('  hello  ')).toBe('hello');
    expect(billingReasonSchema.safeParse('😀'.repeat(BILLING_REASON_MAX)).success).toBe(true);
    const tooLong = '😀'.repeat(BILLING_REASON_MAX + 1);
    expect(billingReasonSchema.safeParse(tooLong).success).toBe(false);
  });

  it.each([
    { name: 'interior NUL', reason: 'a\u0000b' },
    { name: 'lone surrogate', reason: '\uD800' },
  ])('refuses $name', ({ reason }) => {
    expect(billingReasonSchema.safeParse(reason).success).toBe(false);
  });
});

describe('totals', () => {
  it('orderTotalVnd sums unit prices', () => {
    expect(orderTotalVnd([])).toBe(0);
    expect(orderTotalVnd([{ unitPriceVnd: 100_000 }, { unitPriceVnd: 250_000 }])).toBe(350_000);
  });

  it('netCollectedVnd subtracts reversals', () => {
    expect(netCollectedVnd([payment(100_000), reversal(100_000)])).toBe(0);
    expect(netCollectedVnd([payment(100_000), reversal(30_000)])).toBe(70_000);
    expect(netCollectedVnd([reversal(30_000)])).toBe(-30_000);
  });

  it('orderPaidVnd counts an applied credit and netCollectedVnd ignores it', () => {
    const credit = { kind: 'credit' as const, amountVnd: 70_000 };
    expect(orderPaidVnd([payment(100_000), credit])).toBe(170_000);
    expect(orderPaidVnd([payment(100_000), credit, reversal(30_000)])).toBe(140_000);
    expect(netCollectedVnd([payment(100_000), credit])).toBe(100_000);
  });

  it('availableCreditVnd is the unallocated cash pool over active orders', () => {
    const active = (id: string, totalVnd: number) => ({
      id,
      status: 'active' as const,
      totalVnd,
    });
    const entry = (
      kind: 'payment' | 'reversal' | 'credit',
      amountVnd: number,
      orderId: string | null,
    ) => ({
      kind,
      amountVnd,
      orderId,
    });
    expect(availableCreditVnd([], [])).toBe(0);
    expect(availableCreditVnd([], [entry('payment', 300_000, null)])).toBe(300_000);
    expect(availableCreditVnd([active('a', 100_000)], [entry('payment', 250_000, 'a')])).toBe(
      150_000,
    );
    expect(
      availableCreditVnd(
        [active('a', 100_000), active('b', 100_000)],
        [entry('payment', 300_000, null)],
      ),
    ).toBe(300_000);
    expect(
      availableCreditVnd(
        [active('a', 100_000)],
        [entry('payment', 300_000, null), entry('credit', 100_000, 'a')],
      ),
    ).toBe(200_000);
    expect(
      availableCreditVnd(
        [{ id: 'c', status: 'cancelled', totalVnd: 100_000 }],
        [entry('payment', 100_000, 'c')],
      ),
    ).toBe(100_000);
  });

  it('throws RangeError when a sum exceeds safe integers', () => {
    expect(() =>
      orderTotalVnd([{ unitPriceVnd: Number.MAX_SAFE_INTEGER }, { unitPriceVnd: 1 }]),
    ).toThrow(RangeError);
    expect(() => netCollectedVnd([payment(Number.MAX_SAFE_INTEGER), payment(1)])).toThrow(
      RangeError,
    );
  });

  it('debtFromTotals gives signed debt and customer credit', () => {
    expect(debtFromTotals(300_000, 100_000)).toEqual({
      orderedVnd: 300_000,
      collectedVnd: 100_000,
      debtVnd: 200_000,
      creditVnd: 0,
    });
    expect(debtFromTotals(300_000, 500_000)).toEqual({
      orderedVnd: 300_000,
      collectedVnd: 500_000,
      debtVnd: -200_000,
      creditVnd: 200_000,
    });
  });

  it('debtFromTotals subtracts grant-applied spend and keeps collected as net cash (S32-02a)', () => {
    expect(debtFromTotals(10_000_000, 0, 10_000_000)).toEqual({
      orderedVnd: 10_000_000,
      collectedVnd: 0,
      debtVnd: 0,
      creditVnd: 0,
    });
    expect(debtFromTotals(10_000_000, 8_000_000, 4_000_000)).toEqual({
      orderedVnd: 10_000_000,
      collectedVnd: 8_000_000,
      debtVnd: -2_000_000,
      creditVnd: 2_000_000,
    });
    expect(debtFromTotals(300_000, 100_000, 0)).toEqual(debtFromTotals(300_000, 100_000));
    expect(() => debtFromTotals(1, 0, 1.5)).toThrow(RangeError);
    expect(() => debtFromTotals(1, 0, Number.MAX_SAFE_INTEGER + 2)).toThrow(RangeError);
  });
});

describe('price times quantity totals (S25-02b)', () => {
  it.each([
    { name: 'no lines', items: [], expected: 0 },
    { name: 'quantity omitted counts as 1', items: [{ unitPriceVnd: 100_000 }], expected: 100_000 },
    {
      name: 'product line 3 x 150k',
      items: [{ unitPriceVnd: 150_000, quantity: 3 }],
      expected: 450_000,
    },
    {
      name: 'service 300k + product 2 x 150k',
      items: [{ unitPriceVnd: 300_000 }, { unitPriceVnd: 150_000, quantity: 2 }],
      expected: 600_000,
    },
  ])('orderTotalVnd: $name', ({ items, expected }) => {
    expect(orderTotalVnd(items)).toBe(expected);
  });

  it('lineTotalVnd throws RangeError when price times quantity is not a safe integer', () => {
    expect(lineTotalVnd({ unitPriceVnd: 150_000, quantity: 3 })).toBe(450_000);
    expect(() => lineTotalVnd({ unitPriceVnd: Number.MAX_SAFE_INTEGER, quantity: 2 })).toThrow(
      RangeError,
    );
    expect(() => orderTotalVnd([{ unitPriceVnd: Number.MAX_SAFE_INTEGER, quantity: 2 }])).toThrow(
      RangeError,
    );
  });

  it('customerDebt uses price times quantity, ignores cancelled orders, follows reversals', () => {
    const orders = [
      {
        status: 'active' as const,
        items: [{ unitPriceVnd: 300_000 }, { unitPriceVnd: 150_000, quantity: 2 }],
      },
      { status: 'cancelled' as const, items: [{ unitPriceVnd: 150_000, quantity: 3 }] },
    ];
    expect(customerDebt(orders, [payment(200_000)]).debtVnd).toBe(400_000);
    expect(customerDebt(orders, [payment(200_000), reversal(200_000)]).debtVnd).toBe(600_000);
  });
});

describe('customerDebt', () => {
  it.each([
    {
      name: 'active 300k, paid 100k',
      orders: [activeOrder(300_000)],
      entries: [payment(100_000)],
      expected: { orderedVnd: 300_000, collectedVnd: 100_000, debtVnd: 200_000, creditVnd: 0 },
    },
    {
      name: 'two orders, general payment subtracted from the sum',
      orders: [activeOrder(200_000), activeOrder(100_000)],
      entries: [payment(150_000)],
      expected: { orderedVnd: 300_000, collectedVnd: 150_000, debtVnd: 150_000, creditVnd: 0 },
    },
    {
      name: 'overpay: active 300k, paid 500k',
      orders: [activeOrder(300_000)],
      entries: [payment(500_000)],
      expected: {
        orderedVnd: 300_000,
        collectedVnd: 500_000,
        debtVnd: -200_000,
        creditVnd: 200_000,
      },
    },
    {
      name: 'cancelled order still in the array, paid 100k, no other order',
      orders: [{ status: 'cancelled' as const, items: [serviceItem(300_000)] }],
      entries: [payment(100_000)],
      expected: { orderedVnd: 0, collectedVnd: 100_000, debtVnd: -100_000, creditVnd: 100_000 },
    },
    {
      name: 'payment 100k and its reversal 100k',
      orders: [],
      entries: [payment(100_000), reversal(100_000)],
      expected: { orderedVnd: 0, collectedVnd: 0, debtVnd: 0, creditVnd: 0 },
    },
    {
      name: 'no orders, no entries',
      orders: [],
      entries: [],
      expected: { orderedVnd: 0, collectedVnd: 0, debtVnd: 0, creditVnd: 0 },
    },
  ])('$name', ({ orders, entries, expected }) => {
    expect(customerDebt(orders, entries)).toEqual(expected);
  });
});

describe('periodRevenueVnd', () => {
  it.each([
    { at: '2026-12-09T16:59:59.999999Z', included: false },
    { at: '2026-12-09T17:00:00Z', included: true },
    { at: '2026-12-10T16:59:59.999999Z', included: true },
    { at: '2026-12-10T17:00:00Z', included: false },
  ])('Vietnam day 2026-12-10: $at included = $included', ({ at, included }) => {
    const entries = [{ ...payment(100_000), createdAt: at }];
    expect(periodRevenueVnd(entries, '2026-12-10', '2026-12-10')).toBe(included ? 100_000 : 0);
  });

  it('sums only entries inside the Vietnam day boundaries', () => {
    const entries = [
      { ...payment(700_000), createdAt: '2026-12-09T16:59:59.999999Z' },
      { ...payment(100_000), createdAt: '2026-12-09T17:00:00Z' },
      { ...payment(50_000), createdAt: '2026-12-10T16:59:59.999999Z' },
      { ...payment(900_000), createdAt: '2026-12-10T17:00:00Z' },
    ];
    expect(periodRevenueVnd(entries, '2026-12-10', '2026-12-10')).toBe(150_000);
  });

  it('includes both boundary days for a multi-day range', () => {
    const entries = [
      { ...payment(100_000), createdAt: '2026-12-09T17:00:00Z' },
      { ...payment(200_000), createdAt: '2026-12-11T16:59:59Z' },
      { ...payment(400_000), createdAt: '2026-12-11T17:00:00Z' },
    ];
    expect(periodRevenueVnd(entries, '2026-12-10', '2026-12-11')).toBe(300_000);
  });

  it('a reversal dated in the period, payment before it, gives negative revenue', () => {
    const entries = [
      { ...payment(100_000), createdAt: '2026-12-09T10:00:00Z' },
      { ...reversal(100_000), createdAt: '2026-12-10T03:00:00Z' },
    ];
    expect(periodRevenueVnd(entries, '2026-12-10', '2026-12-10')).toBe(-100_000);
  });

  it('returns 0 when from is after to', () => {
    const entries = [{ ...payment(100_000), createdAt: '2026-12-10T03:00:00Z' }];
    expect(periodRevenueVnd(entries, '2026-12-11', '2026-12-10')).toBe(0);
  });

  it.each([
    { name: 'invalid from day before the from > to return', from: '2026-13-40', to: '2026-12-10' },
    { name: 'invalid to day', from: '2026-12-10', to: '2026-12-32' },
  ])('throws RangeError for $name', ({ from, to }) => {
    expect(() => periodRevenueVnd([], from, to)).toThrow(RangeError);
  });

  it.each([
    { name: 'invalid timestamp', at: 'not-a-timestamp' },
    { name: 'timezone-less timestamp', at: '2026-12-10T03:00:00' },
    { name: 'non-UTC offset timestamp', at: '2026-12-10T03:00:00+07:00' },
  ])('rejects $name', ({ at }) => {
    const entries = [{ ...payment(100_000), createdAt: at }];
    expect(() => periodRevenueVnd(entries, '2026-12-10', '2026-12-10')).toThrow(RangeError);
  });
});

describe('reversalRefusal', () => {
  it.each([
    { kind: 'payment' as const, reversed: false, expected: null },
    { kind: 'payment' as const, reversed: true, expected: 'PAYMENT_ALREADY_REVERSED' },
    { kind: 'reversal' as const, reversed: false, expected: 'PAYMENT_NOT_REVERSIBLE' },
    { kind: 'reversal' as const, reversed: true, expected: 'PAYMENT_NOT_REVERSIBLE' },
  ])('$kind, alreadyReversed=$reversed -> $expected', ({ kind, reversed, expected }) => {
    expect(reversalRefusal(kind, reversed)).toBe(expected);
  });
});

describe('vndFromText', () => {
  it.each([
    { text: '0', expected: 0 },
    { text: '-5', expected: -5 },
    { text: '1.5', expected: null },
    { text: '', expected: null },
    { text: '9007199254740993', expected: null },
  ])('$text', ({ text, expected }) => {
    if (expected === null) {
      expect(() => vndFromText(text)).toThrow(RangeError);
    } else {
      expect(vndFromText(text)).toBe(expected);
    }
  });
});

describe('read schemas (S20-01a)', () => {
  const summary = { orderedVnd: 0, collectedVnd: 50_000, debtVnd: -50_000, creditVnd: 50_000 };

  it('debtSummarySchema accepts a negative debt and refuses a negative credit or extra key', () => {
    expect(debtSummarySchema.parse(summary)).toEqual(summary);
    expect(debtSummarySchema.safeParse({ ...summary, creditVnd: -1 }).success).toBe(false);
    expect(debtSummarySchema.safeParse({ ...summary, note: 'x' }).success).toBe(false);
  });

  const grantRow = {
    id: '0192f3a0-0000-7000-8000-0000000000a1',
    amountVnd: 10_000_000,
    remainingVnd: 7_000_000,
    expiresOn: '2027-06-30',
    open: true,
    voucherName: 'Voucher 10 trieu',
  };
  const split = {
    cashCreditVnd: 0,
    grantCreditVnd: 7_000_000,
    grantAppliedVnd: 3_000_000,
    grants: [grantRow],
  };

  it('billingSummarySchema adds the non-negative available credit pool', () => {
    const billing = { ...summary, creditAvailableVnd: 50_000, ...split };
    expect(billingSummarySchema.parse(billing)).toEqual(billing);
    expect(billingSummarySchema.safeParse({ ...billing, creditAvailableVnd: -1 }).success).toBe(
      false,
    );
    expect(billingSummarySchema.safeParse(summary).success).toBe(false);
  });

  it('billingSummarySchema requires the cash/grant split and refuses negatives', () => {
    const billing = { ...summary, creditAvailableVnd: 50_000, ...split };
    for (const key of ['cashCreditVnd', 'grantCreditVnd', 'grantAppliedVnd', 'grants'] as const) {
      const rest: Record<string, unknown> = { ...billing };
      delete rest[key];
      expect(billingSummarySchema.safeParse(rest).success, key).toBe(false);
    }
    for (const key of ['cashCreditVnd', 'grantCreditVnd', 'grantAppliedVnd'] as const) {
      expect(billingSummarySchema.safeParse({ ...billing, [key]: -1 }).success, key).toBe(false);
    }
    expect(billingSummarySchema.safeParse({ ...billing, grants: [] }).success).toBe(true);
  });

  it('billingGrantSchema is strict: no reason, actor or source key, bad expiry refused', () => {
    expect(billingGrantSchema.parse(grantRow)).toEqual(grantRow);
    expect(billingGrantSchema.parse({ ...grantRow, expiresOn: null }).expiresOn).toBeNull();
    expect(billingGrantSchema.parse({ ...grantRow, voucherName: null }).voucherName).toBeNull();
    const unnamed: Record<string, unknown> = { ...grantRow };
    delete unnamed.voucherName;
    expect(billingGrantSchema.safeParse(unnamed).success).toBe(false);
    for (const extra of ['reason', 'actorUserId', 'orderItemId', 'source', 'closed']) {
      expect(billingGrantSchema.safeParse({ ...grantRow, [extra]: 'x' }).success, extra).toBe(
        false,
      );
    }
    for (const bad of [
      { amountVnd: 0 },
      { remainingVnd: -1 },
      { id: 'nope' },
      { open: 'yes' },
      { voucherName: 1 },
      { expiresOn: '2027-02-31' },
      { expiresOn: '30/06/2027' },
      { expiresOn: '2027-06-30T00:00:00Z' },
    ]) {
      expect(
        billingGrantSchema.safeParse({ ...grantRow, ...bad }).success,
        JSON.stringify(bad),
      ).toBe(false);
    }
  });

  it('billingSummarySchema keeps every grant (no cap) and refuses a leaked reason key inside a grant', () => {
    const billing = { ...summary, creditAvailableVnd: 50_000, ...split };
    const many = (n: number) => Array.from({ length: n }, () => grantRow);
    expect(billingSummarySchema.safeParse({ ...billing, grants: many(100) }).success).toBe(true);
    expect(billingSummarySchema.safeParse({ ...billing, grants: many(101) }).success).toBe(true);
    expect(
      billingSummarySchema.safeParse({ ...billing, grants: [{ ...grantRow, reason: 'x' }] })
        .success,
    ).toBe(false);
  });

  it('recordedCustomerPaymentSchema adds optional credit allocations only', () => {
    const payment = {
      id: '0192f3a0-0000-7000-8000-0000000000b1',
      orderId: '0192f3a0-0000-7000-8000-0000000000b2',
      branchId: '0192f3a0-0000-7000-8000-0000000000b3',
      branchName: 'Cơ sở 1',
      amountVnd: 5_000_000,
      method: 'credit',
      kind: 'credit',
      reversesPaymentId: null,
      reason: null,
      actorUserId: '0192f3a0-0000-7000-8000-0000000000b4',
      actorName: null,
      createdAt: '2026-12-23T03:00:00.000Z',
      reversed: false,
    };
    expect(recordedCustomerPaymentSchema.parse(payment)).toEqual(payment);
    const allocations = [
      { grantId: '0192f3a0-0000-7000-8000-0000000000a1', amountVnd: 4_000_000 },
      { grantId: null, amountVnd: 1_000_000 },
    ];
    expect(recordedCustomerPaymentSchema.parse({ ...payment, allocations }).allocations).toEqual(
      allocations,
    );
    for (const bad of [
      [],
      [{ grantId: null, amountVnd: 0 }],
      [{ grantId: 'nope', amountVnd: 1 }],
      [{ grantId: null, amountVnd: 1, reason: 'x' }],
    ]) {
      expect(
        recordedCustomerPaymentSchema.safeParse({ ...payment, allocations: bad }).success,
        JSON.stringify(bad),
      ).toBe(false);
    }
    expect(recordedCustomerPaymentSchema.safeParse({ ...payment, extra: 1 }).success).toBe(false);
    // The base schema stays strict: the package sale reply must not grow `allocations`.
    expect(customerPaymentSchema.safeParse({ ...payment, allocations }).success).toBe(false);
  });

  it('customerPaymentListSchema refuses 51 items', () => {
    const payment = {
      id: SERVICE_ID,
      orderId: null,
      branchId: BRANCH_ID,
      branchName: 'B',
      amountVnd: 1,
      method: 'cash',
      kind: 'payment',
      reversesPaymentId: null,
      reason: null,
      actorUserId: PACKAGE_ID,
      actorName: null,
      createdAt: '2026-12-17T00:00:00.000000Z',
      reversed: false,
    };
    const page = (length: number) => ({
      items: Array.from({ length }, () => payment),
      nextCursor: null,
    });
    expect(customerPaymentListSchema.safeParse(page(50)).success).toBe(true);
    expect(customerPaymentListSchema.safeParse(page(51)).success).toBe(false);
  });
});

describe('branch order list schemas (S25-05a)', () => {
  const parse = (q: unknown) => branchOrderListQuerySchema.safeParse(q);
  const BRANCH_UPPER = BRANCH_ID.toUpperCase();

  it('defaults the limit and lowercases ids', () => {
    const r = parse({ branchId: BRANCH_UPPER, createdBy: PACKAGE_ID.toUpperCase() });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.limit).toBe(ORDER_PAGE_DEFAULT);
      expect(r.data.branchId).toBe(BRANCH_ID);
      expect(r.data.createdBy).toBe(PACKAGE_ID);
    }
  });

  it('accepts a day range and from = to', () => {
    expect(parse({ branchId: BRANCH_ID, from: '2026-12-01', to: '2026-12-01' }).success).toBe(true);
    expect(parse({ branchId: BRANCH_ID, from: '2026-12-01', to: '2026-12-31' }).success).toBe(true);
  });

  it.each([
    { name: 'missing branchId', q: {} },
    { name: 'impossible day', q: { branchId: BRANCH_ID, from: '2026-02-31' } },
    { name: 'badly formed day', q: { branchId: BRANCH_ID, to: '2026-2-1' } },
    { name: 'year zero', q: { branchId: BRANCH_ID, from: '0000-01-01' } },
    { name: 'from after to', q: { branchId: BRANCH_ID, from: '2026-12-02', to: '2026-12-01' } },
    {
      name: 'limit above the maximum',
      q: { branchId: BRANCH_ID, limit: String(ORDER_PAGE_MAX + 1) },
    },
    { name: 'unknown key', q: { branchId: BRANCH_ID, phone: '0900000000' } },
    { name: 'bad createdBy', q: { branchId: BRANCH_ID, createdBy: 'x' } },
  ])('refuses $name', ({ q }) => {
    expect(parse(q).success).toBe(false);
  });

  const order = {
    id: SERVICE_ID,
    branchId: BRANCH_ID,
    branchName: 'B',
    status: 'active',
    cancelReason: null,
    version: 1,
    createdBy: PACKAGE_ID,
    createdByName: null,
    createdAt: '2026-12-17T00:00:00.000Z',
    totalVnd: 0,
    items: [],
    customerId: PRODUCT_ID,
    customerName: null,
  };

  it('branchOrderSchema accepts a null customer name and refuses a phone key', () => {
    expect(branchOrderSchema.safeParse(order).success).toBe(true);
    expect(branchOrderSchema.safeParse({ ...order, phone: '0900000000' }).success).toBe(false);
  });
});

describe('S32-01 grant ledger constants', () => {
  it.each<[string, readonly string[], string[]]>([
    [
      'ledger kinds',
      CUSTOMER_LEDGER_KINDS,
      ['payment', 'reversal', 'credit', 'grant', 'grant_close'],
    ],
    ['ledger methods', CUSTOMER_LEDGER_METHODS, ['cash', 'transfer', 'card', 'credit', 'grant']],
    [
      'grant sources',
      CUSTOMER_GRANT_SOURCES,
      ['voucher', 'session_conversion', 'service_return', 'product_return', 'adjustment'],
    ],
    ['grant close reasons', CUSTOMER_GRANT_CLOSE_REASONS, ['expired', 'voided']],
    ['return handlings', CUSTOMER_RETURN_HANDLINGS, ['restock', 'discard']],
    // The grant kinds never reach the counter's record/reverse contract.
    ['payment kinds (unchanged)', CUSTOMER_PAYMENT_KINDS, ['payment', 'reversal', 'credit']],
    [
      'record methods (unchanged)',
      CUSTOMER_PAYMENT_RECORD_METHODS,
      ['cash', 'transfer', 'card', 'credit'],
    ],
  ])('%s', (_name, actual, expected) => {
    expect(actual).toEqual(expected);
  });
});

describe('voucher order lines (S32-04)', () => {
  const VOUCHER_ID = 'f6666666-6666-4666-8666-666666666666';
  const voucherItem = (unitPriceVnd: number, voucherId = VOUCHER_ID) => ({
    kind: 'voucher' as const,
    voucherId,
    unitPriceVnd,
  });

  it('accepts a voucher line and lower-cases its id', () => {
    const parsed = orderItemsSchema.parse([voucherItem(7_000_000, VOUCHER_ID.toUpperCase())]);
    expect(parsed).toEqual([voucherItem(7_000_000)]);
  });

  it.each([
    { price: 1, ok: true },
    { price: 0, ok: false },
    { price: -1, ok: false },
    { price: 1.5, ok: false },
    { price: MAX_UNIT_PRICE_VND, ok: true },
    { price: MAX_UNIT_PRICE_VND + 1, ok: false },
  ])('unit price $price -> accepted $ok', ({ price, ok }) => {
    expect(orderItemsSchema.safeParse([voucherItem(price)]).success).toBe(ok);
  });

  it.each([
    ['quantity', { quantity: 1 }],
    ['faceValueVnd', { faceValueVnd: 10_000_000 }],
    ['name', { name: 'Voucher' }],
    ['validDays', { validDays: 90 }],
  ])(
    'rejects the client-supplied key %s (strict body, the server owns the snapshot)',
    (_k, extra) => {
      expect(orderItemsSchema.safeParse([{ ...voucherItem(7_000_000), ...extra }]).success).toBe(
        false,
      );
    },
  );

  it('rejects a voucher line without an id or with a malformed id', () => {
    expect(orderItemsSchema.safeParse([{ kind: 'voucher', unitPriceVnd: 1000 }]).success).toBe(
      false,
    );
    expect(orderItemsSchema.safeParse([voucherItem(1000, 'not-a-uuid')]).success).toBe(false);
  });

  it('allows the same voucher twice but still refuses the same product twice', () => {
    expect(orderItemsSchema.safeParse([voucherItem(1000), voucherItem(1000)]).success).toBe(true);
    expect(orderItemsSchema.safeParse([productItem(1), productItem(2)]).success).toBe(false);
  });

  it('keeps the 1..20 line bound', () => {
    const lines = (count: number) => Array.from({ length: count }, () => voucherItem(1000));
    expect(orderItemsSchema.safeParse(lines(20)).success).toBe(true);
    expect(orderItemsSchema.safeParse(lines(21)).success).toBe(false);
  });

  it('totals voucher lines by unit price', () => {
    expect(orderTotalVnd([voucherItem(7_000_000), serviceItem(300_000)])).toBe(7_300_000);
  });

  it('defines the two refusal codes', () => {
    expect(CUSTOMER_ORDER_ERROR_CODES.ORDER_VOUCHER_UNAVAILABLE).toBe('ORDER_VOUCHER_UNAVAILABLE');
    expect(CUSTOMER_ORDER_ERROR_CODES.ORDER_VOUCHER_PRICE_CHANGED).toBe(
      'ORDER_VOUCHER_PRICE_CHANGED',
    );
  });

  it('customerOrderItemSchema carries the four snapshot fields', () => {
    const base = {
      id: SERVICE_ID,
      kind: 'voucher' as const,
      serviceId: null,
      serviceName: null,
      customerPackageId: null,
      packageTitle: null,
      unitPriceVnd: 7_000_000,
      quantity: 1,
      productId: null,
      productName: null,
      voucherId: VOUCHER_ID,
      voucherName: 'Voucher 7tr',
      faceValueVnd: 10_000_000,
      validDays: 90,
    };
    expect(customerOrderItemSchema.parse(base)).toEqual(base);
    expect(customerOrderItemSchema.safeParse({ ...base, validDays: null }).success).toBe(true);
    expect(customerOrderItemSchema.safeParse({ ...base, faceValueVnd: 0 }).success).toBe(false);
    expect(customerOrderItemSchema.safeParse({ ...base, validDays: 3651 }).success).toBe(false);
    const withoutId: Record<string, unknown> = { ...base };
    delete withoutId.voucherId;
    expect(customerOrderItemSchema.safeParse(withoutId).success).toBe(false);
  });
});

describe('balance adjustments (S33-04)', () => {
  const body = { branchId: BRANCH_ID, amountVnd: 200_000, reason: 'Bù do lỗi dịch vụ' };

  it('accepts a branch, an amount and a reason; ids are lower-cased and the reason trimmed', () => {
    expect(
      adjustCustomerBalanceBodySchema.parse({
        ...body,
        branchId: BRANCH_ID.toUpperCase(),
        reason: `  ${body.reason} `,
      }),
    ).toEqual(body);
    expect(
      adjustCustomerBalanceBodySchema.safeParse({ ...body, amountVnd: MAX_PAYMENT_VND }).success,
    ).toBe(true);
    expect(voidBalanceAdjustmentBodySchema.parse({ reason: ' Nhầm khách ' })).toEqual({
      reason: 'Nhầm khách',
    });
  });

  it.each([0, -1, 1.5, '200000', MAX_PAYMENT_VND + 1])('rejects amountVnd %s', (amountVnd) => {
    expect(adjustCustomerBalanceBodySchema.safeParse({ ...body, amountVnd }).success).toBe(false);
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['301 characters', 'a'.repeat(BILLING_REASON_MAX + 1)],
    ['missing', undefined],
  ])('rejects a reason that is %s on both bodies', (_name, reason) => {
    expect(adjustCustomerBalanceBodySchema.safeParse({ ...body, reason }).success).toBe(false);
    expect(voidBalanceAdjustmentBodySchema.safeParse({ reason }).success).toBe(false);
  });

  it('rejects an extra key: an adjustment has no expiry', () => {
    expect(
      adjustCustomerBalanceBodySchema.safeParse({ ...body, expiresOn: '2027-01-01' }).success,
    ).toBe(false);
    expect(
      voidBalanceAdjustmentBodySchema.safeParse({ reason: 'Nhầm', amountVnd: 1 }).success,
    ).toBe(false);
  });

  it('the reply has no room for the reason', () => {
    const reply = {
      grantId: SERVICE_ID,
      branchId: BRANCH_ID,
      amountVnd: 200_000,
      status: 'open' as const,
    };
    expect(balanceAdjustmentSchema.parse(reply)).toEqual(reply);
    expect(balanceAdjustmentSchema.safeParse({ ...reply, reason: 'x' }).success).toBe(false);
    expect(balanceAdjustmentSchema.safeParse({ ...reply, status: 'closed' }).success).toBe(false);
  });

  it('has exactly three error codes', () => {
    expect(CUSTOMER_BALANCE_ERROR_CODES).toEqual({
      GRANT_IN_USE: 'GRANT_IN_USE',
      GRANT_ALREADY_CLOSED: 'GRANT_ALREADY_CLOSED',
      GRANT_NOT_ADJUSTMENT: 'GRANT_NOT_ADJUSTMENT',
    });
  });
});
