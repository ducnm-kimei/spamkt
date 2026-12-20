// S20-01b: the pure helpers of the "Đơn & thu" tab.
import { describe, expect, it } from 'vitest';
import {
  billingDate,
  canReverse,
  orderMoney,
  orderNo,
  refundableOrderVnd,
  splitPayments,
  unpaidOrderCount,
  type CustomerOrder,
  type CustomerPayment,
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
