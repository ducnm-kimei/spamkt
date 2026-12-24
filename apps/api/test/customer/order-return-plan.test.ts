// S33-02b: the pure plan of one order return (over-return protection) and its request hash. No DB.
import { describe, expect, it } from 'vitest';
import {
  type OrderReturnLineInput,
  type OrderReturnRefusal,
  orderReturnRequestHash,
  planOrderReturn,
  type ReturnableItem,
} from '../../src/modules/customer/billing/order-return-plan.js';

const PRODUCT_LINE = '0195f000-0000-7000-8000-0000000000a1';
const SERVICE_LINE = '0195f000-0000-7000-8000-0000000000a2';
const PACKAGE_LINE = '0195f000-0000-7000-8000-0000000000a3';
const VOUCHER_LINE = '0195f000-0000-7000-8000-0000000000a4';
const UNKNOWN_LINE = '0195f000-0000-7000-8000-0000000000af';
const PRODUCT = '0195f000-0000-7000-8000-0000000000b1';

const item = (patch: Partial<ReturnableItem> = {}): ReturnableItem => ({
  id: PRODUCT_LINE,
  kind: 'product',
  productId: PRODUCT,
  quantity: 3,
  costTotalVnd: 90_000,
  returnedQuantity: 0,
  ...patch,
});
const single = (id: string, kind: ReturnableItem['kind']): ReturnableItem =>
  item({ id, kind, productId: null, quantity: 1, costTotalVnd: null });
const itemsWith = (returnedQuantity = 0): ReturnableItem[] => [
  item({ returnedQuantity }),
  single(SERVICE_LINE, 'service'),
  single(PACKAGE_LINE, 'package'),
  single(VOUCHER_LINE, 'voucher'),
];
const line = (patch: Partial<OrderReturnLineInput> = {}): OrderReturnLineInput => ({
  orderItemId: PRODUCT_LINE,
  quantity: 2,
  valueVnd: 200_000,
  handling: 'restock',
  ...patch,
});

describe('planOrderReturn', () => {
  it('plans a product line, also when it is worth nothing', () => {
    expect(planOrderReturn(itemsWith(), [line({ valueVnd: 0 })])).toEqual({
      ok: true,
      lines: [
        {
          orderItemId: PRODUCT_LINE,
          quantity: 2,
          valueVnd: 0,
          handling: 'restock',
          lineNo: 1,
          kind: 'product',
          grantSource: 'product_return',
          productId: PRODUCT,
          costTotalVnd: 90_000,
          boughtQuantity: 3,
          returnedBefore: 0,
        },
      ],
    });
  });

  it('plans a service line without a handling', () => {
    expect(
      planOrderReturn(itemsWith(), [
        line({ orderItemId: SERVICE_LINE, quantity: 1, handling: null }),
      ]),
    ).toMatchObject({
      ok: true,
      lines: [{ kind: 'service', grantSource: 'service_return', productId: null, handling: null }],
    });
  });

  it('counts what earlier returns took', () => {
    expect(planOrderReturn(itemsWith(2), [line({ quantity: 1 })])).toMatchObject({
      ok: true,
      lines: [{ quantity: 1, returnedBefore: 2 }],
    });
  });

  it('splits one order line over two return lines, numbered in input order', () => {
    expect(
      planOrderReturn(itemsWith(), [
        line({ quantity: 1 }),
        line({ quantity: 2, handling: 'discard' }),
      ]),
    ).toMatchObject({
      ok: true,
      lines: [
        { lineNo: 1, quantity: 1, handling: 'restock', returnedBefore: 0 },
        { lineNo: 2, quantity: 2, handling: 'discard', returnedBefore: 0 },
      ],
    });
  });

  it('matches ids in any case and gives them back in lower case', () => {
    expect(
      planOrderReturn(
        [item({ id: PRODUCT_LINE.toUpperCase(), productId: PRODUCT.toUpperCase() })],
        [line({ quantity: 1 }), line({ orderItemId: PRODUCT_LINE.toUpperCase() })],
      ),
    ).toMatchObject({
      ok: true,
      lines: [
        { orderItemId: PRODUCT_LINE, productId: PRODUCT },
        { orderItemId: PRODUCT_LINE, productId: PRODUCT },
      ],
    });
  });

  it.each<[string, OrderReturnRefusal, number, OrderReturnLineInput[]]>([
    ['more than what is left', 'RETURN_QUANTITY_EXCEEDED', 2, [line()]],
    [
      'two lines that together exceed the purchase',
      'RETURN_QUANTITY_EXCEEDED',
      0,
      [line(), line({ handling: 'discard' })],
    ],
    [
      'the same order line twice with ids in different case',
      'RETURN_QUANTITY_EXCEEDED',
      0,
      [line(), line({ orderItemId: PRODUCT_LINE.toUpperCase() })],
    ],
    [
      'a service with a handling',
      'RETURN_HANDLING_INVALID',
      0,
      [line({ orderItemId: SERVICE_LINE, quantity: 1 })],
    ],
    ['a product without a handling', 'RETURN_HANDLING_INVALID', 0, [line({ handling: null })]],
    [
      'a package',
      'RETURN_ITEM_NOT_RETURNABLE',
      0,
      [line({ orderItemId: PACKAGE_LINE, quantity: 1, handling: null })],
    ],
    [
      'a voucher',
      'RETURN_ITEM_NOT_RETURNABLE',
      0,
      [line({ orderItemId: VOUCHER_LINE, quantity: 1, handling: null })],
    ],
    ['an unknown line', 'RETURN_ITEM_NOT_FOUND', 0, [line({ orderItemId: UNKNOWN_LINE })]],
    [
      'an unknown line after a line with another problem',
      'RETURN_ITEM_NOT_FOUND',
      0,
      [line({ quantity: 9 }), line({ orderItemId: UNKNOWN_LINE })],
    ],
  ])('refuses %s: %s', (_name, code, returned, lines) => {
    expect(planOrderReturn(itemsWith(returned), lines)).toEqual({ ok: false, code });
  });

  it.each<[string, OrderReturnLineInput[]]>([
    ['no line', []],
    ['quantity 0', [line({ quantity: 0 })]],
    ['quantity 1.5', [line({ quantity: 1.5 })]],
    ['quantity 1000', [line({ quantity: 1000 })]],
    ['value -1', [line({ valueVnd: -1 })]],
    ['value 0.5', [line({ valueVnd: 0.5 })]],
    ['value 2147483648', [line({ valueVnd: 2_147_483_648 })]],
  ])('throws RangeError for %s', (_name, lines) => {
    expect(() => planOrderReturn(itemsWith(), lines)).toThrow(RangeError);
  });

  it('accepts the largest value of a line', () => {
    expect(planOrderReturn(itemsWith(), [line({ valueVnd: 2_147_483_647 })]).ok).toBe(true);
  });
});

describe('orderReturnRequestHash', () => {
  type Input = Parameters<typeof orderReturnRequestHash>[0];
  const input = (patch: Partial<Input> = {}): Input => ({
    userId: '0195f000-0000-7000-8000-0000000000c1',
    customerId: '0195f000-0000-7000-8000-0000000000c2',
    orderId: '0195f000-0000-7000-8000-0000000000c3',
    reason: 'Wrong size',
    lines: [line(), line({ orderItemId: SERVICE_LINE, quantity: 1, handling: null })],
    ...patch,
  });
  const base = orderReturnRequestHash(input());

  it('is a sha256 in hex', () => {
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each<[string, Partial<Input>]>([
    ['line order', { lines: [...input().lines].reverse() }],
    [
      'the case of the ids',
      {
        userId: input().userId.toUpperCase(),
        customerId: input().customerId.toUpperCase(),
        orderId: input().orderId.toUpperCase(),
        lines: input().lines.map((l) => ({ ...l, orderItemId: l.orderItemId.toUpperCase() })),
      },
    ],
    ['spaces around the reason', { reason: '  Wrong size ' }],
  ])('ignores %s', (_name, patch) => {
    expect(orderReturnRequestHash(input(patch))).toBe(base);
  });

  const withFirst = (patch: Partial<OrderReturnLineInput>): Partial<Input> => ({
    lines: [line(patch), ...input().lines.slice(1)],
  });
  it.each<[string, Partial<Input>]>([
    ['quantity', withFirst({ quantity: 1 })],
    ['value', withFirst({ valueVnd: 200_001 })],
    ['handling', withFirst({ handling: 'discard' })],
    ['order line', withFirst({ orderItemId: UNKNOWN_LINE })],
    ['reason', { reason: 'Broken' }],
    ['order', { orderId: UNKNOWN_LINE }],
    ['customer', { customerId: UNKNOWN_LINE }],
    ['user', { userId: UNKNOWN_LINE }],
  ])('changes with the %s', (_name, patch) => {
    expect(orderReturnRequestHash(input(patch))).not.toBe(base);
  });
});
