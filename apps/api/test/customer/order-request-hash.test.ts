// S25-03d: the canonical request hash of an order create (pure, no DB).
import type * as shared from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { orderRequestHash } from '../../src/modules/customer/billing/order-request-hash.js';

const USER = '0195f000-0000-7000-8000-000000000001';
const CUSTOMER = '0195f000-0000-7000-8000-000000000002';
const BRANCH = '0195f000-0000-7000-8000-000000000003';
const WAREHOUSE = '0195f000-0000-7000-8000-000000000004';
const SERVICE = '0195f000-0000-7000-8000-000000000005';
const PRODUCT = '0195f000-0000-7000-8000-000000000006';
const PACKAGE = '0195f000-0000-7000-8000-000000000007';
const OTHER = '0195f000-0000-7000-8000-0000000000aa';

type Body = {
  branchId: string;
  warehouseId?: string | undefined;
  items: readonly shared.OrderItemInput[];
};
const product = (
  over: Partial<{ productId: string; quantity: number; unitPriceVnd: number }> = {},
) =>
  ({
    kind: 'product',
    productId: PRODUCT,
    quantity: 2,
    unitPriceVnd: 150_000,
    ...over,
  }) as const;
const service = { kind: 'service', serviceId: SERVICE, unitPriceVnd: 300_000 } as const;
const body = (over: Partial<Body> = {}): Body => ({
  branchId: BRANCH,
  warehouseId: WAREHOUSE,
  items: [product(), service],
  ...over,
});
const hash = (b: Body = body(), user = USER, customer = CUSTOMER) =>
  orderRequestHash(user, customer, b);

describe('orderRequestHash', () => {
  it('is 64 hex characters and stable for the same inputs', () => {
    expect(hash()).toMatch(/^[0-9a-f]{64}$/);
    expect(hash()).toBe(hash());
  });

  it('ignores the order of the lines', () => {
    expect(hash(body({ items: [service, product()] }))).toBe(hash());
  });

  it('ignores the case of uuids in the user, customer and branch', () => {
    expect(hash(body(), USER.toUpperCase(), CUSTOMER.toUpperCase())).toBe(hash());
  });

  it('treats an omitted and an undefined warehouse the same', () => {
    const omitted: Body = { branchId: BRANCH, items: [product(), service] };
    expect(hash(omitted)).toBe(hash(body({ warehouseId: undefined })));
  });

  it('changes with the quantity, price, branch, warehouse, customer and user', () => {
    const base = hash();
    expect(hash(body({ items: [product({ quantity: 3 }), service] }))).not.toBe(base);
    expect(hash(body({ items: [product({ unitPriceVnd: 150_001 }), service] }))).not.toBe(base);
    expect(hash(body({ branchId: OTHER }))).not.toBe(base);
    expect(hash(body({ warehouseId: OTHER }))).not.toBe(base);
    expect(hash(body({ warehouseId: undefined }))).not.toBe(base);
    expect(hash(body(), USER, OTHER)).not.toBe(base);
    expect(hash(body(), OTHER)).not.toBe(base);
  });

  it('changes with the item id and the item kind', () => {
    const base = hash(body({ items: [service] }));
    expect(
      hash(body({ items: [{ kind: 'service', serviceId: OTHER, unitPriceVnd: 300_000 }] })),
    ).not.toBe(base);
    expect(
      hash(
        body({ items: [{ kind: 'package', customerPackageId: SERVICE, unitPriceVnd: 300_000 }] }),
      ),
    ).not.toBe(base);
    expect(
      hash(
        body({ items: [{ kind: 'package', customerPackageId: PACKAGE, unitPriceVnd: 300_000 }] }),
      ),
    ).not.toBe(
      hash(body({ items: [{ kind: 'package', customerPackageId: OTHER, unitPriceVnd: 300_000 }] })),
    );
  });
});
