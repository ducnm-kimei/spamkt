import { describe, expect, it } from 'vitest';
import {
  portalBalanceEntrySchema,
  portalBalanceHistorySchema,
  portalOrderListQuerySchema,
  portalOrderListSchema,
  portalPaymentListSchema,
  portalTreatmentHistoryQuerySchema,
  portalTreatmentHistorySchema,
} from './portal-billing.ts';

const id = '0192f3a0-0000-7000-8000-000000000001';
const payment = {
  id,
  orderId: null,
  branchName: 'Cơ sở 1',
  amountVnd: 100000,
  method: 'cash',
  kind: 'payment',
  createdAt: '2026-12-01T03:00:00.123Z',
  reversed: false,
  orderItems: [],
};
const order = {
  id,
  branchName: 'Cơ sở 1',
  status: 'active',
  createdAt: '2026-12-01T03:00:00.123Z',
  totalVnd: 150000,
  paidVnd: 50000,
  remainingVnd: 100000,
  payments: [{ ...payment, orderId: id }],
  items: [{ id, kind: 'service', name: 'Massage', unitPriceVnd: 150000, quantity: 1 }],
};
const list = {
  items: [order],
  nextCursor: null,
  totalSpentVnd: 150000,
  creditAvailableVnd: 0,
  cashCreditVnd: 0,
  grantCreditVnd: 0,
};

describe('portalOrderListQuerySchema', () => {
  it('defaults the page size and accepts an optional order tab', () => {
    expect(portalOrderListQuerySchema.parse({})).toEqual({ limit: 30 });
    expect(portalOrderListQuerySchema.parse({ tab: 'treatment', limit: '20' })).toEqual({
      tab: 'treatment',
      limit: 20,
    });
    expect(portalOrderListQuerySchema.parse({ tab: 'product' })).toEqual({
      tab: 'product',
      limit: 30,
    });
  });

  it.each([{ tab: 'payments' }, { tab: 'package' }, { tab: 'product', extra: true }, { limit: 0 }])(
    'rejects the invalid query %j',
    (query) => {
      expect(portalOrderListQuerySchema.safeParse(query).success).toBe(false);
    },
  );
});

describe('portalOrderListSchema', () => {
  it('accepts a valid list, a package line without a name and an empty list', () => {
    expect(portalOrderListSchema.safeParse(list).success).toBe(true);
    const pkg = {
      ...order,
      items: [{ id, kind: 'package', name: null, unitPriceVnd: 0, quantity: 1 }],
    };
    expect(portalOrderListSchema.safeParse({ ...list, items: [pkg] }).success).toBe(true);
    expect(
      portalOrderListSchema.safeParse({
        items: [],
        nextCursor: null,
        totalSpentVnd: 0,
        creditAvailableVnd: 0,
        cashCreditVnd: 0,
        grantCreditVnd: 0,
      }).success,
    ).toBe(true);
  });

  it.each(['createdBy', 'cancelReason', 'version'])('rejects the extra order key %s', (key) => {
    const bad = { ...list, items: [{ ...order, [key]: 'x' }] };
    expect(portalOrderListSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects serviceId on a line', () => {
    const line = { id, kind: 'service', name: 'x', unitPriceVnd: 1, quantity: 1, serviceId: id };
    const bad = { ...list, items: [{ ...order, items: [line] }] };
    expect(portalOrderListSchema.safeParse(bad).success).toBe(false);
  });

  describe('order lines', () => {
    const withLine = (line: unknown) => ({ ...list, items: [{ ...order, items: [line] }] });
    const okLine = { id, kind: 'service', name: 'Massage', unitPriceVnd: 150000, quantity: 1 };
    const accepts = (line: unknown) => portalOrderListSchema.safeParse(withLine(line)).success;

    it('accepts the base list', () => {
      expect(portalOrderListSchema.safeParse(list).success).toBe(true);
    });

    it.each([
      ['service quantity 1', okLine],
      ['service quantity 999', { ...okLine, quantity: 999 }],
      ['package without name', { ...okLine, kind: 'package', name: null, unitPriceVnd: 0 }],
      [
        'product quantity 2',
        { ...okLine, kind: 'product', name: 'Serum', unitPriceVnd: 500000, quantity: 2 },
      ],
      ['product quantity 1', { ...okLine, kind: 'product', name: 'Serum', quantity: 1 }],
      ['product quantity 999', { ...okLine, kind: 'product', name: 'Serum', quantity: 999 }],
    ])('accepts %s', (_name, line) => {
      expect(accepts(line)).toBe(true);
    });

    it.each([0, 1000, -1, 1.5])('rejects quantity %s', (quantity) => {
      expect(accepts({ ...okLine, quantity })).toBe(false);
    });

    it('rejects a missing quantity', () => {
      const line: Record<string, unknown> = { ...okLine };
      delete line.quantity;
      expect(accepts(line)).toBe(false);
    });

    it.each([
      'productId',
      'productName',
      'serviceId',
      'customerPackageId',
      'packageTitle',
      'voucherId',
      'voucherName',
      'faceValueVnd',
      'validDays',
    ])('rejects the leaked line key %s', (key) => {
      expect(accepts({ ...okLine, [key]: key === 'productName' ? 'x' : id })).toBe(false);
    });
  });

  it('rejects a negative totalSpentVnd', () => {
    expect(portalOrderListSchema.safeParse({ ...list, totalSpentVnd: -1 }).success).toBe(false);
  });

  it('accepts a positive available credit and rejects a negative one', () => {
    expect(portalOrderListSchema.safeParse({ ...list, creditAvailableVnd: 50000 }).success).toBe(
      true,
    );
    expect(portalOrderListSchema.safeParse({ ...list, creditAvailableVnd: -1 }).success).toBe(
      false,
    );
  });
});

describe('portalTreatmentHistoryQuerySchema', () => {
  it('defaults the page size and accepts a cursor', () => {
    expect(portalTreatmentHistoryQuerySchema.parse({})).toEqual({ limit: 30 });
    expect(portalTreatmentHistoryQuerySchema.parse({ limit: '20', cursor: 'c1' })).toEqual({
      limit: 20,
      cursor: 'c1',
    });
  });

  it.each([{ limit: 0 }, { limit: 51 }, { tab: 'treatment' }, { customerId: id }])(
    'rejects the invalid query %j',
    (query) => {
      expect(portalTreatmentHistoryQuerySchema.safeParse(query).success).toBe(false);
    },
  );
});

describe('portalTreatmentHistorySchema', () => {
  const entry = {
    id,
    kind: 'package',
    name: 'Trị mụn 10 buổi',
    branchName: 'Cơ sở 1',
    at: '2026-12-01T03:00:00.123Z',
    priceVnd: 9000000,
    status: 'active',
    packageId: id,
  };
  const page = {
    items: [entry],
    nextCursor: null,
    totalSpentVnd: 9000000,
    creditAvailableVnd: 0,
    cashCreditVnd: 0,
    grantCreditVnd: 0,
  };

  it('accepts package and appointment entries and an empty page', () => {
    expect(portalTreatmentHistorySchema.safeParse(page).success).toBe(true);
    expect(
      portalTreatmentHistorySchema.safeParse({
        ...page,
        items: [
          {
            ...entry,
            kind: 'appointment',
            name: 'Massage',
            priceVnd: null,
            status: 'completed',
            packageId: null,
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      portalTreatmentHistorySchema.safeParse({
        items: [],
        nextCursor: null,
        totalSpentVnd: 0,
        creditAvailableVnd: 0,
        cashCreditVnd: 0,
        grantCreditVnd: 0,
      }).success,
    ).toBe(true);
  });

  it.each([
    ['unknown kind', { kind: 'service' }],
    ['unknown status', { status: 'pending' }],
    ['negative price', { priceVnd: -1 }],
    ['missing price', { priceVnd: undefined }],
    ['leaked order id', { orderId: id }],
    ['leaked staff id', { createdBy: id }],
    ['leaked cancel reason', { cancelReason: 'x' }],
    ['leaked service id', { serviceId: id }],
  ])('rejects %s', (_name, change) => {
    expect(
      portalTreatmentHistorySchema.safeParse({ ...page, items: [{ ...entry, ...change }] }).success,
    ).toBe(false);
  });

  it('rejects a negative totalSpentVnd', () => {
    expect(portalTreatmentHistorySchema.safeParse({ ...page, totalSpentVnd: -1 }).success).toBe(
      false,
    );
  });

  it('accepts a positive available credit and rejects a negative one', () => {
    expect(
      portalTreatmentHistorySchema.safeParse({ ...page, creditAvailableVnd: 50000 }).success,
    ).toBe(true);
    expect(
      portalTreatmentHistorySchema.safeParse({ ...page, creditAvailableVnd: -1 }).success,
    ).toBe(false);
  });
});

describe('portalPaymentListSchema', () => {
  const wrap = (item: unknown) => ({ items: [item], nextCursor: null });

  it('accepts a payment and a reversal, with the lines of its order', () => {
    expect(portalPaymentListSchema.safeParse(wrap(payment)).success).toBe(true);
    expect(
      portalPaymentListSchema.safeParse(
        wrap({
          ...payment,
          kind: 'reversal',
          orderId: id,
          orderItems: [
            { kind: 'package', name: 'Trị mụn', quantity: 1 },
            { kind: 'product', name: 'Serum', quantity: 2 },
          ],
        }),
      ).success,
    ).toBe(true);
    expect(
      portalPaymentListSchema.safeParse(
        wrap({ ...payment, method: 'credit', kind: 'credit', orderId: id }),
      ).success,
    ).toBe(true);
  });

  it.each(['reason', 'actorUserId', 'actorName', 'reversesPaymentId', 'branchId'])(
    'rejects the extra key %s',
    (key) => {
      expect(portalPaymentListSchema.safeParse(wrap({ ...payment, [key]: 'x' })).success).toBe(
        false,
      );
    },
  );

  it('rejects a missing orderItems or an unknown line kind', () => {
    const missing: Record<string, unknown> = { ...payment };
    delete missing.orderItems;
    expect(portalPaymentListSchema.safeParse(wrap(missing)).success).toBe(false);
    expect(
      portalPaymentListSchema.safeParse(
        wrap({ ...payment, orderItems: [{ kind: 'other', name: 'x', quantity: 1 }] }),
      ).success,
    ).toBe(false);
  });

  it('rejects a zero amount', () => {
    expect(portalPaymentListSchema.safeParse(wrap({ ...payment, amountVnd: 0 })).success).toBe(
      false,
    );
  });
});

describe('portal balance split (S32-03)', () => {
  const treatment = {
    items: [],
    nextCursor: null,
    totalSpentVnd: 0,
    creditAvailableVnd: 100000,
    cashCreditVnd: 60000,
    grantCreditVnd: 40000,
  };
  const orders = { ...treatment };

  it.each([
    ['orders', portalOrderListSchema, orders],
    ['treatment history', portalTreatmentHistorySchema, treatment],
  ] as const)('%s carries the total and both sources', (_name, schema, body) => {
    expect(schema.safeParse(body).success).toBe(true);
  });

  it.each([
    ['orders', portalOrderListSchema, orders],
    ['treatment history', portalTreatmentHistorySchema, treatment],
  ] as const)('%s requires both numbers, non-negative integers', (_name, schema, body) => {
    const noCash: Record<string, unknown> = { ...body };
    delete noCash.cashCreditVnd;
    const noGrant: Record<string, unknown> = { ...body };
    delete noGrant.grantCreditVnd;
    expect(schema.safeParse(noCash).success).toBe(false);
    expect(schema.safeParse(noGrant).success).toBe(false);
    expect(schema.safeParse({ ...body, cashCreditVnd: -1 }).success).toBe(false);
    expect(schema.safeParse({ ...body, grantCreditVnd: -1 }).success).toBe(false);
    expect(schema.safeParse({ ...body, grantCreditVnd: 1.5 }).success).toBe(false);
  });

  it.each([
    ['orders', portalOrderListSchema, orders],
    ['treatment history', portalTreatmentHistorySchema, treatment],
  ] as const)('%s never lists the grants', (_name, schema, body) => {
    expect(schema.safeParse({ ...body, grants: [] }).success).toBe(false);
  });
});

describe('portalBalanceEntrySchema (S33-06e)', () => {
  const entry = {
    id,
    kind: 'spend',
    source: null,
    amountVnd: 1000,
    at: '2026-12-01T03:00:00.123456Z',
    branchName: 'Cơ sở 1',
    expiresOn: null,
    orderCancelled: false,
  };

  it('accepts a spend of cash credit, a grant with a source and an empty page', () => {
    expect(portalBalanceEntrySchema.safeParse(entry).success).toBe(true);
    const grant = { ...entry, kind: 'grant', source: 'voucher', expiresOn: '2027-01-31' };
    expect(portalBalanceHistorySchema.safeParse({ items: [grant], nextCursor: null }).success).toBe(
      true,
    );
    expect(portalBalanceHistorySchema.safeParse({ items: [], nextCursor: null }).success).toBe(
      true,
    );
  });

  it.each(['reason', 'actorUserId', 'grantId', 'orderItemId', 'orderId'])(
    'rejects the extra key %s',
    (key) => {
      expect(portalBalanceEntrySchema.safeParse({ ...entry, [key]: 'x' }).success).toBe(false);
    },
  );

  it.each([{ kind: 'grant_close' }, { source: 'other' }, { amountVnd: 0 }])(
    'rejects the invalid value %j',
    (change) => {
      expect(portalBalanceEntrySchema.safeParse({ ...entry, ...change }).success).toBe(false);
    },
  );
});
