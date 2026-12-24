// @vitest-environment jsdom
// S25-05: read hooks of the retail sale screen. The API is a scripted fetch; no real service is
// reached. Stock values are client-side hints over lot balances and the server stays the authority.
import { QueryClient } from '@tanstack/react-query';
import type { StockBalance } from '@spamkt/shared';
import { act, cleanup, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Product } from '../lib/inventory/products';
import type { Warehouse } from '../lib/inventory/warehouses';
import { MAX_BALANCE_PAGES, useOtherStock, useRetailCatalog } from '../lib/retail/queries';
import { json, mockApi, problem, renderScreen } from './helpers/api-harness';

const BRANCH = '0190b2c0-0000-7000-8000-000000000101';
const OTHER_BRANCH = '0190b2c0-0000-7000-8000-000000000102';
const W1 = '0190b2c0-0000-7000-8000-000000000111';
const W2 = '0190b2c0-0000-7000-8000-000000000112';
const W3 = '0190b2c0-0000-7000-8000-000000000113';
const W4 = '0190b2c0-0000-7000-8000-000000000114';
const W5 = '0190b2c0-0000-7000-8000-000000000115';
const P1 = '0190b2c0-0000-7000-8000-000000000121';
const P2 = '0190b2c0-0000-7000-8000-000000000122';

const warehouse = (over: Partial<Warehouse> = {}): Warehouse => ({
  id: W1,
  name: 'Kho Q1',
  branchId: BRANCH,
  isDefault: true,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

const product = (over: Partial<Product> = {}): Product => ({
  id: P1,
  code: 'SP01',
  name: 'Serum',
  imageUrl: null,
  hasImage: false,
  baseUnit: 'Chai',
  kind: 'retail',
  status: 'active',
  category: null,
  archivedAt: null,
  salePriceVnd: 150_000,
  units: [],
  version: 1,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

const balance = (over: Partial<StockBalance> = {}): StockBalance => ({
  warehouseId: W1,
  productId: P1,
  productCode: 'SP01',
  productName: 'Serum',
  baseUnit: 'Chai',
  lotCode: 'L1',
  expiryDate: null,
  quantity: '1',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function renderProbe<T>(hook: () => T, client = newClient()) {
  const result: { current?: T } = {};
  function Probe() {
    result.current = hook();
    return null;
  }
  const screen = renderScreen(<Probe />, client);
  return { result: result as { current: T }, client, screen };
}

const baseRoutes = (call: { path: string }) => {
  if (call.path === '/inventory/warehouses')
    return json({ items: [warehouse()], nextCursor: null });
  if (call.path === '/inventory/products') return json({ items: [], nextCursor: null });
  if (call.path === '/inventory/balances') return json({ items: [], nextCursor: null });
  return problem(500, 'UNEXPECTED');
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useRetailCatalog', () => {
  it('joins products with summed sellable lots of the default warehouse across pages', async () => {
    const calls = mockApi((call) => {
      if (call.path === '/inventory/warehouses') {
        return json({ items: [warehouse()], nextCursor: null });
      }
      if (call.path === '/inventory/products') {
        return json({
          items: [product(), product({ id: P2, code: 'SP02', name: 'Kem' })],
          nextCursor: null,
        });
      }
      if (call.path === '/inventory/balances') {
        const cursor = new URLSearchParams(call.search).get('cursor');
        if (cursor === null) {
          return json({
            items: [
              balance({ quantity: '2', lotCode: 'L1' }),
              balance({ quantity: '9', lotCode: 'L2', expiryDate: '2000-01-01' }),
            ],
            nextCursor: 'page-2',
          });
        }
        return json({
          items: [balance({ quantity: '1.5', lotCode: 'L3', expiryDate: '2999-12-31' })],
          nextCursor: null,
        });
      }
      return problem(500, 'UNEXPECTED');
    });

    const { result } = renderProbe(() => useRetailCatalog({ branchId: BRANCH, q: '' }));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    expect(result.current.defaultWarehouse?.id).toBe(W1);
    expect(result.current.warehouses.map((w) => w.id)).toEqual([W1]);
    expect(result.current.tiles.map((tile) => [tile.product.id, tile.sellable])).toEqual([
      [P1, 3],
      [P2, 0],
    ]);
    expect(result.current.sellableOf(P1)).toBe(3);
    expect(result.current.sellableOf(P2)).toBe(0);
    expect(result.current.sellableOf('0190b2c0-0000-7000-8000-000000000999')).toBe(0);
    expect(result.current.truncated).toBe(false);
    expect(result.current.hasMoreProducts).toBe(false);

    const balances = calls.filter((call) => call.path === '/inventory/balances');
    expect(balances).toHaveLength(2);
    expect(new URLSearchParams(balances[0]!.search).get('warehouseId')).toBe(W1);
    expect(new URLSearchParams(balances[0]!.search).has('cursor')).toBe(false);
    expect(new URLSearchParams(balances[1]!.search).get('cursor')).toBe('page-2');
  });

  it('uses the warehouse flagged default without re-filtering by branch id', async () => {
    const calls = mockApi((call) => {
      if (call.path === '/inventory/warehouses') {
        return json({
          items: [warehouse({ branchId: OTHER_BRANCH, isDefault: true })],
          nextCursor: null,
        });
      }
      return baseRoutes(call);
    });
    const { result } = renderProbe(() => useRetailCatalog({ branchId: BRANCH, q: '' }));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.defaultWarehouse?.id).toBe(W1);
    const warehouseCall = calls.find((call) => call.path === '/inventory/warehouses');
    expect(warehouseCall).toBeDefined();
    const params = new URLSearchParams(warehouseCall!.search);
    expect(params.get('branchId')).toBe(BRANCH);
    expect(params.get('status')).toBe('active');
  });

  it('reports noDefaultWarehouse and sends no balances request', async () => {
    const calls = mockApi((call) => {
      if (call.path === '/inventory/warehouses') {
        return json({ items: [warehouse({ isDefault: false })], nextCursor: null });
      }
      if (call.path === '/inventory/products') {
        return json({ items: [product()], nextCursor: null });
      }
      return problem(500, 'UNEXPECTED');
    });
    const { result } = renderProbe(() => useRetailCatalog({ branchId: BRANCH, q: '' }));
    await waitFor(() => expect(result.current.status).toBe('noDefaultWarehouse'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(result.current.defaultWarehouse).toBeNull();
    expect(result.current.sellableOf(P1)).toBeNull();
    expect(calls.filter((call) => call.path === '/inventory/balances')).toEqual([]);
  });

  it('reports error when balances fail', async () => {
    mockApi((call) => {
      if (call.path === '/inventory/balances') return problem(500, 'INTERNAL_ERROR');
      return baseRoutes(call);
    });
    const { result } = renderProbe(() => useRetailCatalog({ branchId: BRANCH, q: '' }));
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.sellableOf(P1)).toBeNull();
  });

  it('stops at MAX_BALANCE_PAGES balance pages and marks the catalog truncated', async () => {
    const calls = mockApi((call) => {
      if (call.path === '/inventory/balances') {
        const cursor = new URLSearchParams(call.search).get('cursor');
        const pageNumber = cursor === null ? 1 : Number(cursor.replace('page-', ''));
        const nextCursor = pageNumber <= MAX_BALANCE_PAGES ? `page-${pageNumber + 1}` : null;
        return json({ items: [], nextCursor });
      }
      return baseRoutes(call);
    });
    const { result } = renderProbe(() => useRetailCatalog({ branchId: BRANCH, q: '' }));
    await waitFor(() => expect(result.current.truncated).toBe(true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(calls.filter((call) => call.path === '/inventory/balances')).toHaveLength(
      MAX_BALANCE_PAGES,
    );
  });

  it('sends trimmed q only when present and always kind=retail and status=active', async () => {
    const calls = mockApi(baseRoutes);
    const first = renderProbe(() => useRetailCatalog({ branchId: BRANCH, q: ' serum ' }));
    await waitFor(() => expect(first.result.current.status).toBe('ready'));
    const productCall = calls.find((call) => call.path === '/inventory/products');
    expect(productCall).toBeDefined();
    const params = new URLSearchParams(productCall!.search);
    expect(params.get('q')).toBe('serum');
    expect(params.get('kind')).toBe('retail');
    expect(params.get('status')).toBe('active');
    first.screen.unmount();
    cleanup();
    vi.unstubAllGlobals();

    const emptyCalls = mockApi(baseRoutes);
    const second = renderProbe(() => useRetailCatalog({ branchId: BRANCH, q: '' }));
    await waitFor(() => expect(second.result.current.status).toBe('ready'));
    const emptyProductCall = emptyCalls.find((call) => call.path === '/inventory/products');
    expect(emptyProductCall).toBeDefined();
    const emptyParams = new URLSearchParams(emptyProductCall!.search);
    expect(emptyParams.has('q')).toBe(false);
    expect(emptyParams.get('kind')).toBe('retail');
    expect(emptyParams.get('status')).toBe('active');
  });
});

describe('useOtherStock', () => {
  it('drops the default warehouse and expired lots, resolves names and floors quantities', async () => {
    const calls = mockApi((call) => {
      if (call.path === '/inventory/warehouses') {
        return json({
          items: [
            warehouse({ id: W1, name: 'Kho A' }),
            warehouse({ id: W2, name: 'Kho B', isDefault: false }),
            warehouse({ id: W3, name: 'Kho A', isDefault: false }),
          ],
          nextCursor: null,
        });
      }
      if (call.path === '/inventory/balances') {
        return json({
          items: [
            balance({ warehouseId: W1, quantity: '50' }),
            balance({ warehouseId: W2, lotCode: 'B1', quantity: '12' }),
            balance({ warehouseId: W2, lotCode: 'B2', quantity: '0.9', expiryDate: '2000-01-01' }),
            balance({ warehouseId: W2, lotCode: 'B3', quantity: '0.4' }),
            balance({ warehouseId: W3, lotCode: 'C1', quantity: '2.5' }),
            balance({ warehouseId: W4, lotCode: 'D1', quantity: '1' }),
            balance({ warehouseId: W5, lotCode: 'E1', quantity: '7', expiryDate: '2000-01-01' }),
          ],
          nextCursor: null,
        });
      }
      return problem(500, 'UNEXPECTED');
    });
    const { result } = renderProbe(() =>
      useOtherStock({ productId: P1, defaultWarehouseId: W1, enabled: true }),
    );
    await waitFor(() => expect(result.current.others).toHaveLength(3));
    expect(result.current.isPending).toBe(false);
    expect(result.current.others).toEqual([
      { warehouseId: W4, name: '', sellable: 1 },
      { warehouseId: W3, name: 'Kho A', sellable: 2 },
      { warehouseId: W2, name: 'Kho B', sellable: 12 },
    ]);
    const balanceCall = calls.find((call) => call.path === '/inventory/balances');
    expect(balanceCall).toBeDefined();
    expect(new URLSearchParams(balanceCall!.search).get('productId')).toBe(P1);
    const namesCall = calls.find((call) => call.path === '/inventory/warehouses');
    expect(namesCall).toBeDefined();
    expect(new URLSearchParams(namesCall!.search).get('status')).toBe('all');
  });

  it('makes no request when disabled', async () => {
    const calls = mockApi(() => problem(500, 'UNEXPECTED'));
    const { result } = renderProbe(() =>
      useOtherStock({ productId: P1, defaultWarehouseId: W1, enabled: false }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(calls).toEqual([]);
    expect(result.current.others).toEqual([]);
    expect(result.current.isPending).toBe(false);
  });
});
