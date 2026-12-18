import { describe, expect, it } from 'vitest';
import { portalOrderListSchema, portalPaymentListSchema } from './portal-billing.ts';

const id = '0192f3a0-0000-7000-8000-000000000001';
const order = {
  id,
  branchName: 'Cơ sở 1',
  status: 'active',
  createdAt: '2026-12-01T03:00:00.123Z',
  totalVnd: 150000,
  items: [{ id, kind: 'service', name: 'Massage', unitPriceVnd: 150000 }],
};
const list = { items: [order], nextCursor: null, totalSpentVnd: 150000 };

describe('portalOrderListSchema', () => {
  it('accepts a valid list, a package line without a name and an empty list', () => {
    expect(portalOrderListSchema.safeParse(list).success).toBe(true);
    const pkg = { ...order, items: [{ id, kind: 'package', name: null, unitPriceVnd: 0 }] };
    expect(portalOrderListSchema.safeParse({ ...list, items: [pkg] }).success).toBe(true);
    expect(
      portalOrderListSchema.safeParse({ items: [], nextCursor: null, totalSpentVnd: 0 }).success,
    ).toBe(true);
  });

  it.each(['createdBy', 'cancelReason', 'version'])('rejects the extra order key %s', (key) => {
    const bad = { ...list, items: [{ ...order, [key]: 'x' }] };
    expect(portalOrderListSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects serviceId on a line', () => {
    const line = { id, kind: 'service', name: 'x', unitPriceVnd: 1, serviceId: id };
    const bad = { ...list, items: [{ ...order, items: [line] }] };
    expect(portalOrderListSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects a negative totalSpentVnd', () => {
    expect(portalOrderListSchema.safeParse({ ...list, totalSpentVnd: -1 }).success).toBe(false);
  });
});

const payment = {
  id,
  orderId: null,
  branchName: 'Cơ sở 1',
  amountVnd: 100000,
  method: 'cash',
  kind: 'payment',
  createdAt: '2026-12-01T03:00:00.123Z',
  reversed: false,
};

describe('portalPaymentListSchema', () => {
  const wrap = (item: unknown) => ({ items: [item], nextCursor: null });

  it('accepts a payment and a reversal', () => {
    expect(portalPaymentListSchema.safeParse(wrap(payment)).success).toBe(true);
    expect(portalPaymentListSchema.safeParse(wrap({ ...payment, kind: 'reversal' })).success).toBe(
      true,
    );
  });

  it.each(['reason', 'actorUserId', 'actorName', 'reversesPaymentId', 'branchId'])(
    'rejects the extra key %s',
    (key) => {
      expect(portalPaymentListSchema.safeParse(wrap({ ...payment, [key]: 'x' })).success).toBe(
        false,
      );
    },
  );

  it('rejects a zero amount', () => {
    expect(portalPaymentListSchema.safeParse(wrap({ ...payment, amountVnd: 0 })).success).toBe(
      false,
    );
  });
});
