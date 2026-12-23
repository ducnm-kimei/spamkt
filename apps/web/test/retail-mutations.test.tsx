// @vitest-environment jsdom
// S25-05: retail order and payment hook, and the error-code mapping. The API is a scripted fetch;
// no real service is reached. Covers one Idempotency-Key per unchanged intent, the synchronous
// double-submit guard, the optional payment step with a manual retry, and cache invalidation.
import { QueryClient } from '@tanstack/react-query';
import type { OrderItemInput, Problem } from '@spamkt/shared';
import { act, cleanup, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api/client';
import type { components } from '../lib/api/schema';
import type { Me } from '../lib/auth/use-me';
import { BILLING_KEYS } from '../lib/billing/queries';
import { PACKAGE_KEYS } from '../lib/packages/queries';
import type { PackageSaleRequest } from '../lib/retail/cart';
import { STOCK_KEY } from '../lib/inventory/stock';
import {
  retailErrorKey,
  useRetailPackageSale,
  useRetailSale,
  type SaleInput,
  type SaleState,
} from '../lib/retail/mutations';
import { RETAIL_KEYS } from '../lib/retail/queries';
import { json, mockApi, problem, renderScreen, type Call } from './helpers/api-harness';

const USER = '0190b2c0-0000-7000-8000-000000000201';
const CUSTOMER = '0190b2c0-0000-7000-8000-000000000202';
const BRANCH = '0190b2c0-0000-7000-8000-000000000203';
const WAREHOUSE = '0190b2c0-0000-7000-8000-000000000204';
const PRODUCT = '0190b2c0-0000-7000-8000-000000000205';
const SERVICE = '0190b2c0-0000-7000-8000-000000000206';
const ORDER_ID = '0190b2c0-0000-7000-8000-000000000207';
const PAYMENT_ID = '0190b2c0-0000-7000-8000-000000000208';

type Scope = { all: boolean; branchIds: string[]; assigned: boolean; own: boolean };
const ALL_SCOPE: Scope = { all: true, branchIds: [], assigned: false, own: false };
const ORDER_ONLY: Record<string, Scope> = { 'customer.order': ALL_SCOPE };
const ORDER_AND_PAY: Record<string, Scope> = {
  'customer.order': ALL_SCOPE,
  'customer.payment': ALL_SCOPE,
};

type Order = components['schemas']['CustomerOrderDto'];
const ORDER: Order = {
  id: ORDER_ID,
  branchId: BRANCH,
  branchName: 'Q1',
  cancelReason: null,
  createdAt: '2026-12-19T01:00:00Z',
  createdBy: USER,
  createdByName: 'Staff',
  items: [],
  status: 'active',
  totalVnd: 250_000,
  version: 1,
};

const PRODUCT_ITEM: OrderItemInput = {
  kind: 'product',
  productId: PRODUCT,
  quantity: 2,
  unitPriceVnd: 120_000,
};
const SERVICE_ITEM: OrderItemInput = {
  kind: 'service',
  serviceId: SERVICE,
  unitPriceVnd: 10_000,
};
const ITEMS: OrderItemInput[] = [PRODUCT_ITEM, SERVICE_ITEM];
const EDITED_ITEMS: OrderItemInput[] = [
  { kind: 'product', productId: PRODUCT, quantity: 3, unitPriceVnd: 120_000 },
  { kind: 'service', serviceId: SERVICE, unitPriceVnd: 10_000 },
];
const INPUT: SaleInput = {
  customerId: CUSTOMER,
  branchId: BRANCH,
  items: ITEMS,
  pay: null,
};

const problemFor = (
  status: number,
  code: string,
  details?: NonNullable<Problem['details']>,
): Problem => ({
  type: 'about:blank',
  title: 'x',
  status,
  code,
  instance: '/',
  requestId: 'r',
  ...(details === undefined ? {} : { details }),
});
const apiError = (status: number, code: string) =>
  new ApiError(status, problemFor(status, code), 'r');

const counter = () => {
  let n = 0;
  return () => `key-${++n}`;
};

const headerOf = (call: Call, name: string) =>
  call.headers[name.toLowerCase()] ?? call.headers[name];

type Handler = (n: number) => Response | Promise<Response>;
function saleRoutes(handlers: { order?: Handler; payment?: Handler }) {
  let orders = 0;
  let payments = 0;
  return (call: Call): Response | Promise<Response> => {
    if (call.method === 'POST' && call.path === `/customers/${CUSTOMER}/orders`) {
      orders += 1;
      return handlers.order?.(orders) ?? problem(500, 'UNEXPECTED');
    }
    if (call.method === 'POST' && call.path === `/customers/${CUSTOMER}/payments`) {
      payments += 1;
      return handlers.payment?.(payments) ?? problem(500, 'UNEXPECTED');
    }
    return problem(500, 'UNEXPECTED');
  };
}

function renderSale(
  permissions: Record<string, Scope>,
  makeKey: () => string,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  const result: { current?: ReturnType<typeof useRetailSale> } = {};
  const viewer: Pick<Me, 'permissions'> = { permissions };
  function Probe() {
    result.current = useRetailSale(viewer, makeKey);
    return null;
  }
  const screen = renderScreen(<Probe />, client);
  return { result: result as { current: ReturnType<typeof useRetailSale> }, client, screen };
}

async function actResult<T>(fn: () => Promise<T>): Promise<T> {
  let value!: T;
  await act(async () => {
    value = await fn();
  });
  return value;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('retailErrorKey', () => {
  it.each([
    ['403 permission denied', 403, 'PERMISSION_DENIED', 'forbidden'],
    ['404 not found', 404, 'NOT_FOUND', 'notFound'],
    ['400 bad request', 400, 'BAD_REQUEST', 'invalid'],
    ['500 internal error', 500, 'INTERNAL_ERROR', 'unknown'],
    ['409 insufficient stock', 409, 'INSUFFICIENT_STOCK', 'insufficientStock'],
    ['409 idempotency key reused', 409, 'IDEMPOTENCY_KEY_REUSED', 'idempotencyReused'],
    ['409 other code', 409, 'CONFLICT', 'generic'],
    ['409 voucher price changed', 409, 'ORDER_VOUCHER_PRICE_CHANGED', 'voucherPriceChanged'],
    ['422 voucher unavailable', 422, 'ORDER_VOUCHER_UNAVAILABLE', 'voucherUnavailable'],
    ['422 voucher mixed', 422, 'ORDER_VOUCHER_MIXED', 'voucherMixed'],
    ['422 order insufficient stock', 422, 'ORDER_INSUFFICIENT_STOCK', 'insufficientStock'],
    ['422 order product unavailable', 422, 'ORDER_PRODUCT_UNAVAILABLE', 'productUnavailable'],
    ['422 order warehouse required', 422, 'ORDER_WAREHOUSE_REQUIRED', 'warehouseRequired'],
    ['422 order warehouse unavailable', 422, 'ORDER_WAREHOUSE_UNAVAILABLE', 'warehouseUnavailable'],
    ['422 order too many lots', 422, 'ORDER_TOO_MANY_LOTS', 'tooManyLots'],
    ['422 order service unavailable', 422, 'ORDER_SERVICE_UNAVAILABLE', 'serviceUnavailable'],
    ['422 branch unavailable', 422, 'BRANCH_UNAVAILABLE', 'branchUnavailable'],
    ['422 package service unavailable', 422, 'PACKAGE_SERVICE_UNAVAILABLE', 'serviceUnavailable'],
    ['422 unknown business code', 422, 'ORDER_NOT_EDITABLE', 'generic'],
  ] as const)('maps %s', (_name, status, code, expected) => {
    expect(retailErrorKey(apiError(status, code))).toBe(expected);
  });

  it('maps network failures and non-ApiError values to unknown', () => {
    expect(retailErrorKey(new Error('network down'))).toBe('unknown');
    expect(retailErrorKey({ status: 403 })).toBe('unknown');
    expect(retailErrorKey(null)).toBe('unknown');
  });
});

describe('useRetailSale order creation', () => {
  it('POSTs a product and service sale with an Idempotency-Key and omits warehouseId by default', async () => {
    const calls = mockApi(saleRoutes({ order: () => json(ORDER, 201) }));
    const { result } = renderSale(ORDER_ONLY, counter());
    const state = await actResult(() => result.current.submit(INPUT));

    expect(state).toEqual({ phase: 'done', order: ORDER, paid: false });
    expect(result.current.state).toEqual({ phase: 'done', order: ORDER, paid: false });
    const posts = calls.filter((call) => call.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe(`/customers/${CUSTOMER}/orders`);
    expect(headerOf(posts[0]!, 'Idempotency-Key')).toBe('key-1');
    expect(posts[0]!.body).toEqual({ branchId: BRANCH, items: ITEMS });
    expect('warehouseId' in posts[0]!.body).toBe(false);
  });

  it('includes warehouseId when the caller provides one', async () => {
    const calls = mockApi(saleRoutes({ order: () => json(ORDER, 201) }));
    const { result } = renderSale(ORDER_ONLY, counter());
    const state = await actResult(() =>
      result.current.submit({ ...INPUT, warehouseId: WAREHOUSE }),
    );
    expect(state.phase).toBe('done');
    const post = calls.find((call) => call.method === 'POST');
    expect(post?.body).toEqual({
      branchId: BRANCH,
      items: ITEMS,
      warehouseId: WAREHOUSE,
    });
  });

  it('reuses the key for an identical retry, then rotates it on an edit or after success', async () => {
    const calls = mockApi(
      saleRoutes({
        order: (n) => (n <= 2 ? problem(500, 'INTERNAL_ERROR') : json(ORDER, 201)),
      }),
    );
    const { result } = renderSale(ORDER_ONLY, counter());

    const first = await actResult(() => result.current.submit(INPUT));
    expect(first).toEqual({ phase: 'orderFailed', errorKey: 'unknown', shortages: [] });
    const second = await actResult(() => result.current.submit(INPUT));
    expect(second).toEqual({ phase: 'orderFailed', errorKey: 'unknown', shortages: [] });
    const edited = await actResult(() => result.current.submit({ ...INPUT, items: EDITED_ITEMS }));
    expect(edited).toEqual({ phase: 'done', order: ORDER, paid: false });
    const later = await actResult(() => result.current.submit({ ...INPUT, items: EDITED_ITEMS }));
    expect(later).toEqual({ phase: 'done', order: ORDER, paid: false });

    const posts = calls.filter((call) => call.method === 'POST');
    expect(posts.map((call) => headerOf(call, 'Idempotency-Key'))).toEqual([
      'key-1',
      'key-1',
      'key-2',
      'key-3',
    ]);
  });

  it('sends one request when two submits happen in the same tick', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = mockApi(
      saleRoutes({
        order: () => held.then(() => json(ORDER, 201)),
      }),
    );
    const makeKey = vi.fn(counter());
    const { result } = renderSale(ORDER_ONLY, makeKey);
    let first!: Promise<SaleState>;
    let second!: Promise<SaleState>;
    act(() => {
      first = result.current.submit(INPUT);
      second = result.current.submit(INPUT);
    });
    await expect(second).resolves.toEqual({ phase: 'creating' });
    expect(result.current.state).toEqual({ phase: 'creating' });
    await waitFor(() => expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1));
    release();
    await act(async () => {
      await expect(first).resolves.toEqual({ phase: 'done', order: ORDER, paid: false });
    });
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(makeKey).toHaveBeenCalledTimes(1);
  });

  it('treats a 200 replay of the order create as success', async () => {
    mockApi(saleRoutes({ order: () => json(ORDER, 200) }));
    const { result } = renderSale(ORDER_ONLY, counter());
    const state = await actResult(() => result.current.submit(INPUT));
    expect(state).toEqual({ phase: 'done', order: ORDER, paid: false });
  });

  it('refuses without customer.order, sends nothing and clearError returns to idle', async () => {
    const calls = mockApi(() => problem(500, 'UNEXPECTED'));
    const makeKey = vi.fn(counter());
    const { result } = renderSale({}, makeKey);
    const state = await actResult(() => result.current.submit(INPUT));
    expect(state).toEqual({ phase: 'orderFailed', errorKey: 'forbidden', shortages: [] });
    expect(result.current.state).toEqual(state);
    expect(calls).toEqual([]);
    expect(makeKey).not.toHaveBeenCalled();
    act(() => result.current.clearError());
    expect(result.current.state).toEqual({ phase: 'idle' });
  });

  it('maps an API 403 to forbidden', async () => {
    mockApi(saleRoutes({ order: () => problem(403, 'PERMISSION_DENIED') }));
    const { result } = renderSale(ORDER_ONLY, counter());
    const state = await actResult(() => result.current.submit(INPUT));
    expect(state).toEqual({ phase: 'orderFailed', errorKey: 'forbidden', shortages: [] });
  });

  it('maps a 422 shortage problem onto shortages', async () => {
    mockApi(
      saleRoutes({
        order: () =>
          new Response(
            JSON.stringify(
              problemFor(422, 'ORDER_INSUFFICIENT_STOCK', {
                shortages: [
                  {
                    productId: PRODUCT,
                    requested: 5,
                    available: '2.500',
                    otherWarehouses: [
                      { warehouseId: WAREHOUSE, name: 'Kho B', branchId: BRANCH, available: '12' },
                    ],
                  },
                ],
              }),
            ),
            { status: 422, headers: { 'Content-Type': 'application/json' } },
          ),
      }),
    );
    const { result } = renderSale(ORDER_ONLY, counter());
    const state = await actResult(() => result.current.submit(INPUT));
    expect(state).toEqual({
      phase: 'orderFailed',
      errorKey: 'insufficientStock',
      shortages: [
        {
          productId: PRODUCT,
          requested: 5,
          available: 2,
          others: [{ warehouseId: WAREHOUSE, name: 'Kho B', branchId: BRANCH, available: 12 }],
        },
      ],
    });
  });

  it('reset returns to idle and clears the stored intent so an identical sale gets a new key', async () => {
    const calls = mockApi(
      saleRoutes({
        order: (n) => (n === 1 ? problem(500, 'INTERNAL_ERROR') : json(ORDER, 201)),
      }),
    );
    const { result } = renderSale(ORDER_ONLY, counter());
    const failed = await actResult(() => result.current.submit(INPUT));
    expect(failed.phase).toBe('orderFailed');
    act(() => result.current.reset());
    expect(result.current.state).toEqual({ phase: 'idle' });
    const state = await actResult(() => result.current.submit(INPUT));
    expect(state).toEqual({ phase: 'done', order: ORDER, paid: false });
    const posts = calls.filter((call) => call.method === 'POST');
    expect(posts.map((call) => headerOf(call, 'Idempotency-Key'))).toEqual(['key-1', 'key-2']);
  });
});

describe('useRetailSale payment and invalidation', () => {
  it('pays after creating the order when the viewer may record payments', async () => {
    const calls = mockApi(
      saleRoutes({
        order: () => json(ORDER, 201),
        payment: () => json({ id: PAYMENT_ID }, 201),
      }),
    );
    const { result } = renderSale(ORDER_AND_PAY, counter());
    const state = await actResult(() =>
      result.current.submit({ ...INPUT, pay: { method: 'cash' } }),
    );

    expect(state).toEqual({ phase: 'done', order: ORDER, paid: true });
    const posts = calls.filter((call) => call.method === 'POST');
    expect(posts.map((call) => call.path)).toEqual([
      `/customers/${CUSTOMER}/orders`,
      `/customers/${CUSTOMER}/payments`,
    ]);
    expect(headerOf(posts[0]!, 'Idempotency-Key')).toBe('key-1');
    expect(headerOf(posts[1]!, 'Idempotency-Key')).toBeUndefined();
    expect(posts[1]!.body).toEqual({
      branchId: BRANCH,
      amountVnd: ORDER.totalVnd,
      method: 'cash',
      orderId: ORDER.id,
    });
  });

  it('does not call payments without customer.payment', async () => {
    const calls = mockApi(saleRoutes({ order: () => json(ORDER, 201) }));
    const { result } = renderSale(ORDER_ONLY, counter());
    const state = await actResult(() =>
      result.current.submit({ ...INPUT, pay: { method: 'cash' } }),
    );
    expect(state).toEqual({ phase: 'done', order: ORDER, paid: false });
    expect(calls.filter((call) => call.path.endsWith('/payments'))).toEqual([]);
  });

  it('does not call payments when the order total is 0', async () => {
    const zeroOrder: Order = { ...ORDER, totalVnd: 0 };
    const calls = mockApi(saleRoutes({ order: () => json(zeroOrder, 201) }));
    const { result } = renderSale(ORDER_AND_PAY, counter());
    const state = await actResult(() =>
      result.current.submit({ ...INPUT, pay: { method: 'transfer' } }),
    );
    expect(state).toEqual({ phase: 'done', order: zeroOrder, paid: false });
    expect(calls.filter((call) => call.path.endsWith('/payments'))).toEqual([]);
  });

  it('keeps the order on a failed payment and retries only on a manual call', async () => {
    const calls = mockApi(
      saleRoutes({
        order: () => json(ORDER, 201),
        payment: (n) => (n === 1 ? problem(500, 'INTERNAL_ERROR') : json({ id: PAYMENT_ID }, 201)),
      }),
    );
    const { result } = renderSale(ORDER_AND_PAY, counter());
    const state = await actResult(() =>
      result.current.submit({ ...INPUT, pay: { method: 'cash' } }),
    );
    expect(state).toEqual({ phase: 'payFailed', order: ORDER, errorKey: 'unknown' });
    expect(result.current.pending).toBe(false);

    const paymentCalls = () => calls.filter((call) => call.path.endsWith('/payments'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(paymentCalls()).toHaveLength(1);

    // The failure may have been recorded (no idempotency key): no POST without confirmation.
    const unconfirmed = await actResult(() => result.current.retryPayment('cash'));
    expect(unconfirmed).toEqual({ phase: 'payFailed', order: ORDER, errorKey: 'unknown' });
    const unconfirmedFalse = await actResult(() => result.current.retryPayment('cash', false));
    expect(unconfirmedFalse).toEqual({ phase: 'payFailed', order: ORDER, errorKey: 'unknown' });
    expect(paymentCalls()).toHaveLength(1);

    const retried = await actResult(() => result.current.retryPayment('cash', true));
    expect(retried).toEqual({ phase: 'done', order: ORDER, paid: true });
    expect(paymentCalls()).toHaveLength(2);
    expect(paymentCalls()[1]!.body).toEqual({
      branchId: BRANCH,
      amountVnd: ORDER.totalVnd,
      method: 'cash',
      orderId: ORDER.id,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(paymentCalls()).toHaveLength(2);
  });

  it('retries a known payment failure at once, without confirmation', async () => {
    const calls = mockApi(
      saleRoutes({
        order: () => json(ORDER, 201),
        payment: (n) =>
          n === 1 ? problem(422, 'VALIDATION_FAILED') : json({ id: PAYMENT_ID }, 201),
      }),
    );
    const { result } = renderSale(ORDER_AND_PAY, counter());
    const state = await actResult(() =>
      result.current.submit({ ...INPUT, pay: { method: 'cash' } }),
    );
    expect(state).toEqual({ phase: 'payFailed', order: ORDER, errorKey: 'generic' });
    const retried = await actResult(() => result.current.retryPayment('cash'));
    expect(retried).toEqual({ phase: 'done', order: ORDER, paid: true });
    expect(calls.filter((call) => call.path.endsWith('/payments'))).toHaveLength(2);
  });

  it('releases pending without waiting for the invalidation refetch', async () => {
    mockApi(saleRoutes({ order: () => problem(500, 'INTERNAL_ERROR') }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.spyOn(client, 'invalidateQueries').mockImplementation(
      () => new Promise<void>(() => undefined),
    );
    const { result } = renderSale(ORDER_ONLY, counter(), client);
    const state = await actResult(() => result.current.submit(INPUT));
    expect(state).toEqual({ phase: 'orderFailed', errorKey: 'unknown', shortages: [] });
    expect(result.current.pending).toBe(false);
  });

  it('retryPayment does nothing outside payFailed', async () => {
    const calls = mockApi(() => problem(500, 'UNEXPECTED'));
    const { result } = renderSale(ORDER_AND_PAY, counter());
    const state = await actResult(() => result.current.retryPayment('cash'));
    expect(state).toEqual({ phase: 'idle' });
    expect(calls).toEqual([]);
  });

  it('invalidates billing, debtors, recent retail orders and stock after success', async () => {
    mockApi(saleRoutes({ order: () => json(ORDER, 201) }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderSale(ORDER_ONLY, counter(), client);
    await actResult(() => result.current.submit(INPUT));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: BILLING_KEYS.all(CUSTOMER) });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['customers', 'debtors'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: RETAIL_KEYS.orders });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: STOCK_KEY });
  });

  it('invalidates the same queries after a failed order', async () => {
    mockApi(saleRoutes({ order: () => problem(422, 'ORDER_WAREHOUSE_REQUIRED') }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderSale(ORDER_ONLY, counter(), client);
    const state = await actResult(() => result.current.submit(INPUT));
    expect(state.phase).toBe('orderFailed');
    expect(invalidate).toHaveBeenCalledWith({ queryKey: BILLING_KEYS.all(CUSTOMER) });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['customers', 'debtors'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: RETAIL_KEYS.orders });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: STOCK_KEY });
  });
});

const PACKAGE_ID = '0190b2c0-0000-7000-8000-000000000209';
const PACKAGE_PERMS: Record<string, Scope> = {
  'customer.order': ALL_SCOPE,
  'customer.package': ALL_SCOPE,
};
const PACKAGE_PAY_PERMS: Record<string, Scope> = {
  ...PACKAGE_PERMS,
  'customer.payment': ALL_SCOPE,
};
const PACKAGE_BODY: PackageSaleRequest = {
  package: { catalogPackageId: PACKAGE_ID },
  sale: { branchId: BRANCH, unitPriceVnd: 4_000_000 },
  payment: null,
};
const PAID_BODY: PackageSaleRequest = {
  ...PACKAGE_BODY,
  payment: { amountVnd: 4_000_000, method: 'cash' },
};
const SALE_RESULT = { order: ORDER, package: { id: PACKAGE_ID }, payment: null };
const PAID_RESULT = { ...SALE_RESULT, payment: { id: PAYMENT_ID } };

function packageRoutes(handler: (n: number) => Response | Promise<Response>) {
  let n = 0;
  return (call: Call): Response | Promise<Response> => {
    if (call.method === 'POST' && call.path === `/customers/${CUSTOMER}/package-sales`) {
      n += 1;
      return handler(n);
    }
    return problem(500, 'UNEXPECTED');
  };
}

function renderPackageSale(
  permissions: Record<string, Scope>,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  const result: { current?: ReturnType<typeof useRetailPackageSale> } = {};
  const viewer: Pick<Me, 'permissions'> = { permissions };
  function Probe() {
    result.current = useRetailPackageSale(viewer);
    return null;
  }
  const screen = renderScreen(<Probe />, client);
  return {
    result: result as { current: ReturnType<typeof useRetailPackageSale> },
    client,
    screen,
  };
}

describe('useRetailPackageSale', () => {
  it('POSTs the atomic package sale once, without an Idempotency-Key', async () => {
    const calls = mockApi(packageRoutes(() => json(SALE_RESULT, 201)));
    const { result } = renderPackageSale(PACKAGE_PERMS);
    const state = await actResult(() =>
      result.current.submit({ customerId: CUSTOMER, body: PACKAGE_BODY }),
    );
    expect(state).toEqual({ phase: 'done', order: ORDER, paid: false });
    const posts = calls.filter((call) => call.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe(`/customers/${CUSTOMER}/package-sales`);
    expect(headerOf(posts[0]!, 'Idempotency-Key')).toBeUndefined();
    expect(posts[0]!.body).toEqual(PACKAGE_BODY);
  });

  it('reports paid when the answer carries a payment', async () => {
    const calls = mockApi(packageRoutes(() => json(PAID_RESULT, 201)));
    const { result } = renderPackageSale(PACKAGE_PAY_PERMS);
    const state = await actResult(() =>
      result.current.submit({ customerId: CUSTOMER, body: PAID_BODY }),
    );
    expect(state).toEqual({ phase: 'done', order: ORDER, paid: true });
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual(PAID_BODY);
  });

  it.each([
    ['customer.order', { 'customer.package': ALL_SCOPE }, PACKAGE_BODY],
    ['customer.package', { 'customer.order': ALL_SCOPE }, PACKAGE_BODY],
    ['customer.payment', PACKAGE_PERMS, PAID_BODY],
  ] as const)('is forbidden without %s and sends nothing', async (_name, perms, body) => {
    const calls = mockApi(packageRoutes(() => json(SALE_RESULT, 201)));
    const { result } = renderPackageSale({ ...perms });
    const state = await actResult(() => result.current.submit({ customerId: CUSTOMER, body }));
    expect(state).toEqual({ phase: 'orderFailed', errorKey: 'forbidden', shortages: [] });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['404', 404, 'NOT_FOUND', 'notFound'],
    ['500', 500, 'INTERNAL_ERROR', 'unknown'],
    ['422 service unavailable', 422, 'PACKAGE_SERVICE_UNAVAILABLE', 'serviceUnavailable'],
  ] as const)('maps %s and never retries', async (_name, status, code, errorKey) => {
    const calls = mockApi(packageRoutes(() => problem(status, code)));
    const { result } = renderPackageSale(PACKAGE_PERMS);
    const state = await actResult(() =>
      result.current.submit({ customerId: CUSTOMER, body: PACKAGE_BODY }),
    );
    expect(state).toEqual({ phase: 'orderFailed', errorKey, shortages: [] });
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    act(() => result.current.clearError());
    expect(result.current.state).toEqual({ phase: 'idle' });
  });

  it('sends one POST for a double submit', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = mockApi(
      packageRoutes(async () => {
        await gate;
        return json(SALE_RESULT, 201);
      }),
    );
    const { result } = renderPackageSale(PACKAGE_PERMS);
    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    await act(async () => {
      first = result.current.submit({ customerId: CUSTOMER, body: PACKAGE_BODY });
      second = result.current.submit({ customerId: CUSTOMER, body: PACKAGE_BODY });
      release();
      await Promise.all([first, second]);
    });
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    await waitFor(() => expect(result.current.pending).toBe(false));
  });

  it('invalidates orders and packages after success and after failure', async () => {
    for (const handler of [() => json(SALE_RESULT, 201), () => problem(500, 'INTERNAL_ERROR')]) {
      mockApi(packageRoutes(handler));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const invalidate = vi.spyOn(client, 'invalidateQueries');
      const { result } = renderPackageSale(PACKAGE_PERMS, client);
      await actResult(() => result.current.submit({ customerId: CUSTOMER, body: PACKAGE_BODY }));
      expect(invalidate).toHaveBeenCalledWith({ queryKey: BILLING_KEYS.all(CUSTOMER) });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: RETAIL_KEYS.orders });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: PACKAGE_KEYS.all(CUSTOMER) });
      cleanup();
    }
  });
});
