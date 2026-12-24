// S20-01b: the pure helpers of the "Đơn & thu" tab.
import { MAX_UNIT_PRICE_VND } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  billingDate,
  billingTotals,
  canReverse,
  grantDay,
  orderMoney,
  orderNo,
  orderPaymentState,
  payableOrders,
  previewCreditSpend,
  refundableOrderVnd,
  returnableItems,
  returnableQuantity,
  returnBody,
  splitPayments,
  suggestedReturnVnd,
  unpaidOrderCount,
  type BillingGrant,
  type CustomerOrder,
  type CustomerPayment,
  type ReturnDraft,
} from '../lib/billing/model';

const payment = (over: Partial<CustomerPayment>): CustomerPayment => ({
  id: 'p1',
  orderId: 'o1',
  branchId: 'b1',
  branchName: 'Q1',
  amountVnd: 100_000,
  method: 'cash',
  kind: 'payment',
  reversesPaymentId: null,
  reason: null,
  actorUserId: 'u1',
  actorName: null,
  createdAt: '2026-12-27T17:00:00.000Z',
  reversed: false,
  ...over,
});
const order: CustomerOrder = {
  id: 'o1',
  branchId: 'b1',
  branchName: 'Q1',
  status: 'active',
  cancelReason: null,
  version: 1,
  createdBy: 'u1',
  createdByName: null,
  createdAt: '2026-12-27T17:00:00.000Z',
  totalVnd: 300_000,
  items: [],
};
const loaded = { orders: true, payments: true };

describe('billing model', () => {
  it('numbers an order by the end of its id and dates it in Vietnam time', () => {
    // Built from the tail: web-check (tooling/check-tokens.mjs) scans tests and reads
    // a hash sign followed by 4 hex chars as a raw colour.
    const tail = 'a1b2';
    expect(orderNo(`0190b2c0-0000-7000-8000-00000000${tail}`)).toBe(`#${tail}`);
    expect(billingDate('2026-12-27T17:00:00.000Z')).toBe('28/12/2026');
  });

  it('nets a payment and its reversal to zero, neither reversible', () => {
    const pair = [
      payment({ reversed: true }),
      payment({ id: 'p2', kind: 'reversal', reversesPaymentId: 'p1' }),
    ];
    expect(orderMoney(order, pair)).toEqual({ collectedVnd: 0, remainingVnd: 300_000 });
    expect(pair.map(canReverse)).toEqual([false, false]);
    expect(canReverse(payment({}))).toBe(true);
  });

  it('sums only unreversed payments linked to an order for a cancel refund', () => {
    const linked = [
      payment({ amountVnd: 120_000 }),
      payment({ id: 'p2', amountVnd: 30_000, reversed: true }),
      payment({ id: 'p3', kind: 'reversal', reversesPaymentId: 'p1', amountVnd: 120_000 }),
    ];
    expect(refundableOrderVnd(linked)).toBe(120_000);
    expect(refundableOrderVnd([])).toBe(0);
  });

  it('splits order payments from general ones', () => {
    const { byOrder, general } = splitPayments([payment({}), payment({ id: 'g', orderId: null })]);
    expect(byOrder.get('o1')?.map((p) => p.id)).toEqual(['p1']);
    expect(general.map((p) => p.id)).toEqual(['g']);
  });

  it('counts an applied credit as paid on the order and hides it from payable orders', () => {
    const credit = payment({ id: 'c1', kind: 'credit', method: 'credit', amountVnd: 300_000 });
    expect(orderMoney(order, [credit])).toEqual({ collectedVnd: 300_000, remainingVnd: 0 });
    expect(payableOrders([order], [credit], true)).toEqual([]);
    expect(orderMoney(order, [credit, payment({ id: 'p2', amountVnd: 100_000 })])).toEqual({
      collectedVnd: 400_000,
      remainingVnd: -100_000,
    });
  });

  it('separates per-order paid and remaining totals from unallocated credit', () => {
    expect(
      billingTotals({
        orderedVnd: 12_950_000,
        collectedVnd: 13_500_000,
        debtVnd: -550_000,
        creditVnd: 550_000,
        creditAvailableVnd: 5_550_000,
      }),
    ).toEqual({
      orderedVnd: 12_950_000,
      paidVnd: 7_950_000,
      remainingVnd: 5_000_000,
      availableCreditVnd: 5_550_000,
      cashCreditVnd: 5_550_000,
      grantCreditVnd: 0,
      netDebtVnd: 0,
      netCreditVnd: 550_000,
    });
  });

  it('nets unallocated credit against unpaid orders without a negative balance', () => {
    expect(
      billingTotals({
        orderedVnd: 500_000,
        collectedVnd: 300_000,
        debtVnd: 200_000,
        creditVnd: 0,
        creditAvailableVnd: 100_000,
      }),
    ).toEqual({
      orderedVnd: 500_000,
      paidVnd: 200_000,
      remainingVnd: 300_000,
      availableCreditVnd: 100_000,
      cashCreditVnd: 100_000,
      grantCreditVnd: 0,
      netDebtVnd: 200_000,
      netCreditVnd: 0,
    });
    expect(
      billingTotals({
        orderedVnd: 0,
        collectedVnd: 0,
        debtVnd: 0,
        creditVnd: 0,
      }),
    ).toMatchObject({ paidVnd: 0, remainingVnd: 0, availableCreditVnd: 0 });
  });

  it('names the payment state of each order from its linked ledger', () => {
    expect(orderPaymentState(order, [])).toBe('unpaid');
    expect(orderPaymentState(order, [payment({ amountVnd: 100_000 })])).toBe('partial');
    expect(orderPaymentState(order, [payment({ amountVnd: 300_000 })])).toBe('paid');
    expect(orderPaymentState(order, [payment({ amountVnd: 400_000 })])).toBe('overpaid');
    const credit = payment({ id: 'c1', kind: 'credit', method: 'credit', amountVnd: 300_000 });
    expect(orderPaymentState(order, [credit])).toBe('paid');
    expect(orderPaymentState({ ...order, status: 'cancelled' }, [])).toBe('cancelled');
    expect(orderPaymentState({ ...order, totalVnd: 0 }, [])).toBe('paid');
    expect(
      orderPaymentState(order, [
        payment({ reversed: true }),
        payment({ id: 'p2', kind: 'reversal', reversesPaymentId: 'p1' }),
      ]),
    ).toBe('unpaid');
  });

  it('releases applied credit when an order is cancelled', () => {
    const cancelled: CustomerOrder = { ...order, id: 'cancelled', status: 'cancelled' };
    const active: CustomerOrder = { ...order, id: 'active' };
    const credit = payment({
      id: 'c1',
      orderId: 'cancelled',
      kind: 'credit',
      method: 'credit',
      amountVnd: 300_000,
    });
    expect(orderMoney(cancelled, [credit])).toEqual({
      collectedVnd: 0,
      remainingVnd: 300_000,
    });
    expect(unpaidOrderCount([cancelled, active], [credit], loaded)).toBe(1);
  });

  it('lists payable orders only once the whole ledger is loaded', () => {
    const paid: CustomerOrder = { ...order, id: 'paid', totalVnd: 300_000 };
    const partial: CustomerOrder = { ...order, id: 'partial', totalVnd: 300_000 };
    const over: CustomerOrder = { ...order, id: 'over', totalVnd: 300_000 };
    const free: CustomerOrder = { ...order, id: 'free', totalVnd: 0 };
    const cancelled: CustomerOrder = { ...order, id: 'cancelled', status: 'cancelled' };
    const generalCredit: CustomerOrder = { ...order, id: 'general', totalVnd: 300_000 };
    const ledger = [
      payment({ id: 'p1', orderId: 'paid', amountVnd: 300_000 }),
      payment({ id: 'p2', orderId: 'partial', amountVnd: 100_000 }),
      payment({ id: 'p3', orderId: 'over', amountVnd: 400_000 }),
      payment({ id: 'p4', orderId: null, amountVnd: 500_000 }),
    ];
    const orders = [paid, partial, over, free, cancelled, generalCredit];
    expect(payableOrders(orders, ledger, true).map((o) => o.id)).toEqual(['partial', 'general']);
    expect(payableOrders(orders, ledger, false)).toEqual([]);
  });

  it('offers an order again when its payment is reversed', () => {
    const reversed = [
      payment({ reversed: true }),
      payment({ id: 'p2', kind: 'reversal', reversesPaymentId: 'p1' }),
    ];
    expect(payableOrders([order], reversed, true)).toEqual([order]);
  });

  it('counts unpaid orders only when it can be told', () => {
    expect(unpaidOrderCount([order], [payment({})], loaded)).toBe(1);
    expect(unpaidOrderCount([{ ...order, status: 'cancelled' }], [], loaded)).toBe(0);
    expect(unpaidOrderCount([order], [], { ...loaded, orders: false })).toBeNull();
    expect(unpaidOrderCount([order], [], { ...loaded, payments: false })).toBeNull();
    expect(unpaidOrderCount([order], [payment({ orderId: null })], loaded)).toBeNull();
  });

  it('does not count when a cancelled order still holds money', () => {
    const cancelled: CustomerOrder = { ...order, id: 'o2', status: 'cancelled' };
    const paid = payment({ orderId: 'o2', amountVnd: 300_000 });
    expect(unpaidOrderCount([cancelled, order], [paid], loaded)).toBeNull();
  });

  it('does not count when an active order is overpaid', () => {
    const other: CustomerOrder = { ...order, id: 'o2' };
    const over = payment({ amountVnd: 400_000 });
    expect(unpaidOrderCount([order, other], [over], loaded)).toBeNull();
  });
});

const grant = (over: Partial<BillingGrant>): BillingGrant => ({
  id: 'g1',
  amountVnd: 400_000,
  remainingVnd: 400_000,
  expiresOn: null,
  open: true,
  voucherName: null,
  ...over,
});

describe('billing totals with grants', () => {
  it('counts a grant spent on an order as paid (voucher fully covers the order)', () => {
    expect(
      billingTotals({
        orderedVnd: 10_000_000,
        collectedVnd: 7_000_000,
        debtVnd: 0,
        creditVnd: 0,
        creditAvailableVnd: 7_000_000,
        cashCreditVnd: 0,
        grantCreditVnd: 7_000_000,
        grantAppliedVnd: 3_000_000,
      }),
    ).toMatchObject({
      paidVnd: 10_000_000,
      remainingVnd: 0,
      availableCreditVnd: 7_000_000,
      cashCreditVnd: 0,
      grantCreditVnd: 7_000_000,
    });
  });

  it('adds the applied grant to the allocated cash and caps the total by the ordered amount', () => {
    expect(
      billingTotals({
        orderedVnd: 12_950_000,
        collectedVnd: 13_500_000,
        debtVnd: 0,
        creditVnd: 0,
        creditAvailableVnd: 7_550_000,
        cashCreditVnd: 5_550_000,
        grantCreditVnd: 2_000_000,
        grantAppliedVnd: 1_000_000,
      }),
    ).toMatchObject({ paidVnd: 8_950_000, remainingVnd: 4_000_000 });
    expect(
      billingTotals({
        orderedVnd: 1_000_000,
        collectedVnd: 13_500_000,
        debtVnd: 0,
        creditVnd: 0,
        creditAvailableVnd: 5_550_000,
        cashCreditVnd: 5_550_000,
        grantCreditVnd: 0,
        grantAppliedVnd: 1_000_000,
      }),
    ).toMatchObject({ paidVnd: 1_000_000, remainingVnd: 0 });
  });

  it('falls back to the legacy total as cash credit when the new fields are absent', () => {
    expect(
      billingTotals({
        orderedVnd: 500_000,
        collectedVnd: 300_000,
        debtVnd: 200_000,
        creditVnd: 0,
        creditAvailableVnd: 100_000,
      }),
    ).toMatchObject({ paidVnd: 200_000, cashCreditVnd: 100_000, grantCreditVnd: 0 });
  });
});

describe('previewCreditSpend', () => {
  const A = grant({ id: 'A', amountVnd: 400_000, remainingVnd: 400_000, expiresOn: '2026-12-31' });
  const B = grant({ id: 'B', amountVnd: 300_000, remainingVnd: 300_000 });

  it('spends grants in the given order, then cash credit', () => {
    expect(previewCreditSpend([A, B], 500_000, 1_000_000)).toEqual({
      lines: [
        { grantId: 'A', amountVnd: 400_000 },
        { grantId: 'B', amountVnd: 300_000 },
        { grantId: null, amountVnd: 300_000 },
      ],
      shortfallVnd: 0,
    });
  });

  it('never reorders: a later grant is not taken before an earlier one', () => {
    expect(previewCreditSpend([B, A], 0, 500_000).lines).toEqual([
      { grantId: 'B', amountVnd: 300_000 },
      { grantId: 'A', amountVnd: 200_000 },
    ]);
  });

  it('skips closed grants and grants with nothing left', () => {
    const closed = grant({ id: 'C', open: false, remainingVnd: 900_000 });
    const spent = grant({ id: 'D', remainingVnd: 0 });
    expect(previewCreditSpend([closed, spent, B], 100_000, 350_000)).toEqual({
      lines: [
        { grantId: 'B', amountVnd: 300_000 },
        { grantId: null, amountVnd: 50_000 },
      ],
      shortfallVnd: 0,
    });
  });

  it('reports a shortfall when the amount is above every source', () => {
    expect(previewCreditSpend([A], 100_000, 1_000_000)).toEqual({
      lines: [
        { grantId: 'A', amountVnd: 400_000 },
        { grantId: null, amountVnd: 100_000 },
      ],
      shortfallVnd: 500_000,
    });
  });

  it('uses cash only when there are no grants', () => {
    expect(previewCreditSpend([], 500_000, 200_000)).toEqual({
      lines: [{ grantId: null, amountVnd: 200_000 }],
      shortfallVnd: 0,
    });
  });
});

describe('grantDay', () => {
  it('formats the YYYY-MM-DD string without a timezone shift', () => {
    expect(grantDay('2026-12-31')).toBe('31/12/2026');
    expect(grantDay('2027-01-01')).toBe('01/01/2027');
  });
});

describe('returning order lines', () => {
  const lineId = (n: number) => `0190b2c0-0000-7000-8000-${String(n).padStart(12, '0')}`;
  const item = (
    n: number,
    kind: CustomerOrder['items'][number]['kind'],
    over: Partial<CustomerOrder['items'][number]> = {},
  ): CustomerOrder['items'][number] => ({
    id: lineId(n),
    kind,
    serviceId: null,
    serviceName: null,
    customerPackageId: null,
    packageTitle: null,
    voucherId: null,
    voucherName: null,
    faceValueVnd: null,
    validDays: null,
    productId: null,
    productName: null,
    unitPriceVnd: 150_000,
    quantity: 3,
    ...over,
  });
  const product = item(1, 'product');
  const service = item(2, 'service', { quantity: 1 });
  const sold: CustomerOrder = {
    ...order,
    items: [product, service, item(3, 'package'), item(4, 'voucher')],
  };
  const returned = [{ orderItemId: product.id, quantity: 1 }];
  const draft = (over: Partial<ReturnDraft> = {}): ReturnDraft => ({
    orderItemId: product.id,
    quantity: '2',
    value: '300.000',
    handling: 'discard',
    ...over,
  });

  it('returns services and products only, up to what is left', () => {
    expect(returnableItems(sold)).toEqual([product, service]);
    expect(returnableQuantity(product, returned)).toBe(2);
    expect(returnableQuantity(service, returned)).toBe(1);
    expect(returnableQuantity(product, [{ orderItemId: product.id, quantity: 5 }])).toBe(0);
  });

  it('suggests the sale price of the units, capped at the largest value', () => {
    expect(suggestedReturnVnd(product, 2)).toBe(300_000);
    expect(suggestedReturnVnd({ ...product, unitPriceVnd: MAX_UNIT_PRICE_VND }, 2)).toBe(
      MAX_UNIT_PRICE_VND,
    );
  });

  it('builds the request, skipping lines without a quantity', () => {
    const drafts = [draft(), draft({ orderItemId: service.id, quantity: '0', value: 'x' })];
    expect(returnBody(sold, returned, drafts, ' Dị ứng ')).toEqual({
      reason: 'Dị ứng',
      lines: [{ orderItemId: product.id, quantity: 2, valueVnd: 300_000, handling: 'discard' }],
    });
  });

  it('always sends a null handling for a service', () => {
    const drafts = [draft({ orderItemId: service.id, quantity: '1', handling: 'restock' })];
    expect(returnBody(sold, returned, drafts, 'x')?.lines).toEqual([
      { orderItemId: service.id, quantity: 1, valueVnd: 300_000, handling: null },
    ]);
  });

  it.each<[string, ReturnDraft[], string]>([
    ['no line', [], 'x'],
    ['only empty and zero quantities', [draft({ quantity: ' ' }), draft({ quantity: '0' })], 'x'],
    ['more than what is left', [draft({ quantity: '3' })], 'x'],
    ['a fraction', [draft({ quantity: '1.5' })], 'x'],
    ['a negative quantity', [draft({ quantity: '-1' })], 'x'],
    ['no value', [draft({ value: '' })], 'x'],
    ['a value above the cap', [draft({ value: String(MAX_UNIT_PRICE_VND + 1) })], 'x'],
    ['a product without handling', [draft({ handling: '' })], 'x'],
    ['one bad line among good ones', [draft(), draft({ value: 'abc' })], 'x'],
    ['a line of another kind', [draft({ orderItemId: lineId(3), quantity: '1' })], 'x'],
    ['a blank reason', [draft()], '  '],
  ])('is null with %s', (_name, drafts, reason) =>
    expect(returnBody(sold, returned, drafts, reason)).toBeNull(),
  );
});
