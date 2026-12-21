// @vitest-environment jsdom
// S25-05e: the retail item browsers (product grid with stock hints, service list, keyboard
// listbox). The API is a scripted fetch; no real service is reached.
import type { StockBalance } from '@spamkt/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductBrowser } from '../components/retail/product-grid';
import { ServiceBrowser } from '../components/retail/service-list';
import type { Product } from '../lib/inventory/products';
import type { Warehouse } from '../lib/inventory/warehouses';
import { MAX_BALANCE_PAGES } from '../lib/retail/queries';
import { todayInVn } from '../lib/retail/stock';
import {
  json,
  mockApi,
  ownerMe,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const BRANCH = uid(101);
const W1 = uid(111);
const P1 = uid(121);
const P2 = uid(122);
const P3 = uid(123);
const S1 = uid(131);
const S2 = uid(132);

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
  name: 'Kem dưỡng',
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
  productName: 'Kem dưỡng',
  baseUnit: 'Chai',
  lotCode: 'L1',
  expiryDate: null,
  quantity: '1',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

const service = (over: { id?: string; name?: string; priceVnd?: number | null } = {}) => ({
  id: over.id ?? S1,
  name: over.name ?? 'Peel da',
  priceVnd: 'priceVnd' in over ? (over.priceVnd ?? null) : 300_000,
});

const yesterday = () => {
  const date = new Date(`${todayInVn()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
};

interface Routes {
  warehouses?: () => Response;
  products?: (call: Call) => Response;
  balances?: (call: Call) => Response;
  services?: (call: Call) => Response;
}

function setup(routes: Routes = {}) {
  return mockApi((call) => {
    if (call.path === '/me') return json(ownerMe);
    if (call.path === '/inventory/warehouses') {
      return routes.warehouses?.() ?? json({ items: [warehouse()], nextCursor: null });
    }
    if (call.path === '/inventory/products') {
      return routes.products?.(call) ?? json({ items: [], nextCursor: null });
    }
    if (call.path === '/inventory/balances') {
      return routes.balances?.(call) ?? json({ items: [], nextCursor: null });
    }
    if (call.path === '/services') {
      return routes.services?.(call) ?? json({ items: [] });
    }
    return problem(500, 'UNEXPECTED');
  });
}

const productCalls = (calls: Call[]) => calls.filter((call) => call.path === '/inventory/products');
const balanceCalls = (calls: Call[]) => calls.filter((call) => call.path === '/inventory/balances');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ProductBrowser', () => {
  it('hides sold-out products and shows them disabled after "Hiện cả hàng hết"', async () => {
    setup({
      products: () =>
        json({
          items: [product(), product({ id: P2, code: 'SP02', name: 'Xà phòng' })],
          nextCursor: null,
        }),
      balances: () =>
        json({
          items: [balance({ quantity: '5' }), balance({ productId: P2, quantity: '0' })],
          nextCursor: null,
        }),
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={vi.fn()} />);

    const inStock = await screen.findByRole('option', { name: /Kem dưỡng/ });
    expect(inStock.textContent).toContain('Còn 5');
    expect(screen.queryByRole('option', { name: /Xà phòng/ })).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Hiện cả hàng hết' }));
    const soldOut = await screen.findByRole('option', { name: /Xà phòng/ });
    expect(soldOut.getAttribute('aria-disabled')).toBe('true');
    expect(within(soldOut).getByText(/Hết hàng/)).toBeTruthy();
  });

  it('excludes expired lots and floors fractional sellable stock', async () => {
    setup({
      products: () =>
        json({
          items: [
            product(),
            product({ id: P2, code: 'SP02', name: 'Serum' }),
            product({ id: P3, code: 'SP03', name: 'Mặt nạ' }),
          ],
          nextCursor: null,
        }),
      balances: (call) => {
        if (call.path === '/inventory/balances') {
          return json({
            items: [
              balance({ productId: P1, quantity: '10', expiryDate: yesterday() }),
              balance({ productId: P2, quantity: '2.900', lotCode: 'L2' }),
              balance({ productId: P3, quantity: '0.4', lotCode: 'L3' }),
              balance({ productId: P3, quantity: '0.7', lotCode: 'L4' }),
            ],
            nextCursor: null,
          });
        }
        return json({ items: [], nextCursor: null });
      },
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={vi.fn()} />);

    const serum = await screen.findByRole('option', { name: /Serum/ });
    expect(within(serum).getByText(/Còn 2/)).toBeTruthy();
    const mask = screen.getByRole('option', { name: /Mặt nạ/ });
    expect(within(mask).getByText(/Còn 1/)).toBeTruthy();
    expect(screen.queryByRole('option', { name: /Kem dưỡng/ })).toBeNull();
  });

  it('shows the sale price or "Nhập giá", never 0đ when the price is absent', async () => {
    const noPrice = product({ id: P2, code: 'SP02', name: 'Serum' });
    delete noPrice.salePriceVnd;
    setup({
      products: () => json({ items: [product(), noPrice], nextCursor: null }),
      balances: () =>
        json({
          items: [
            balance({ productId: P1, quantity: '5' }),
            balance({ productId: P2, quantity: '3', lotCode: 'L2' }),
          ],
          nextCursor: null,
        }),
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={vi.fn()} />);

    const priced = await screen.findByRole('option', { name: /Kem dưỡng/ });
    expect(priced.textContent).toContain('150.000đ');
    const unpriced = screen.getByRole('option', { name: /Serum/ });
    expect(unpriced.textContent).toContain('Nhập giá');
    expect(unpriced.textContent).not.toContain('0đ');
  });

  it('sends the trimmed search after the debounce and keeps kind/status filters', async () => {
    const calls = setup({
      products: (call) => {
        const q = new URLSearchParams(call.search).get('q');
        return json({
          items: q === 'serum' ? [product({ id: P2, code: 'SP02', name: 'Serum' })] : [product()],
          nextCursor: null,
        });
      },
      balances: () =>
        json({
          items: [
            balance({ productId: P1, quantity: '5' }),
            balance({ productId: P2, quantity: '3', lotCode: 'L2' }),
          ],
          nextCursor: null,
        }),
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={vi.fn()} />);
    const input = await screen.findByRole('combobox');
    await screen.findByRole('option', { name: /Kem dưỡng/ });

    fireEvent.change(input, { target: { value: '  serum  ' } });
    const serumCalls = () =>
      productCalls(calls).filter((call) => new URLSearchParams(call.search).get('q') === 'serum');
    expect(serumCalls()).toHaveLength(0);

    await waitFor(() => expect(serumCalls()).toHaveLength(1));
    await screen.findByRole('option', { name: /Serum/ });
    for (const call of productCalls(calls)) {
      const params = new URLSearchParams(call.search);
      expect(params.get('kind')).toBe('retail');
      expect(params.get('status')).toBe('active');
    }
  });

  it('keeps the search input mounted and focused while a new search loads and picks nothing stale', async () => {
    const onAdd = vi.fn();
    setup({
      products: (call) => {
        const q = new URLSearchParams(call.search).get('q');
        return json({
          items: q === 'serum' ? [product({ id: P2, code: 'SP02', name: 'Serum' })] : [product()],
          nextCursor: null,
        });
      },
      balances: () =>
        json({
          items: [
            balance({ productId: P1, quantity: '5' }),
            balance({ productId: P2, quantity: '3', lotCode: 'L2' }),
          ],
          nextCursor: null,
        }),
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={onAdd} />);
    const input = (await screen.findByRole('combobox')) as HTMLInputElement;
    await screen.findByRole('option', { name: /Kem dưỡng/ });
    input.focus();

    // Typed a newer search; the debounce has not fired, so the old product is not selectable.
    fireEvent.change(input, { target: { value: 'serum' } });
    expect(screen.getByRole('combobox')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onAdd).not.toHaveBeenCalled();

    // The new query is pending now (or settled): the same input node stays, focus is kept.
    await waitFor(() => expect(screen.getByRole('combobox')).toBe(input));
    expect(document.activeElement).toBe(input);
    await screen.findByRole('option', { name: /Serum/ });
    expect(screen.getByRole('combobox')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-expanded')).toBe('true');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: P2, name: 'Serum' }), 3);
  });

  it('picks with ArrowDown/Enter, resets the input and keeps focus; Enter alone picks the first', async () => {
    const onAdd = vi.fn();
    setup({
      products: () =>
        json({
          items: [product(), product({ id: P2, code: 'SP02', name: 'Serum' })],
          nextCursor: null,
        }),
      balances: () =>
        json({
          items: [
            balance({ productId: P1, quantity: '5' }),
            balance({ productId: P2, quantity: '3', lotCode: 'L2' }),
          ],
          nextCursor: null,
        }),
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={onAdd} />);
    const input = (await screen.findByRole('combobox')) as HTMLInputElement;
    await screen.findByRole('option', { name: /Serum/ });
    input.focus();

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: P2, name: 'Serum' }), 3);
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: 'kem' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);

    onAdd.mockClear();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: P1, name: 'Kem dưỡng' }), 5);
  });

  it('skips a disabled sold-out item on Enter and wraps around with ArrowUp', async () => {
    const onAdd = vi.fn();
    setup({
      products: () =>
        json({
          items: [product(), product({ id: P2, code: 'SP02', name: 'Serum' })],
          nextCursor: null,
        }),
      balances: () =>
        json({
          items: [
            balance({ productId: P1, quantity: '0' }),
            balance({ productId: P2, quantity: '4', lotCode: 'L2' }),
          ],
          nextCursor: null,
        }),
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={onAdd} />);
    await screen.findByRole('option', { name: /Serum/ });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hiện cả hàng hết' }));
    const soldOut = await screen.findByRole('option', { name: /Kem dưỡng/ });
    expect(soldOut.getAttribute('aria-disabled')).toBe('true');

    const input = screen.getByRole('combobox');
    input.focus();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: P2 }), 4);

    onAdd.mockClear();
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: P2 }), 4);
  });

  it('adds the clicked option once and returns focus to the input', async () => {
    const onAdd = vi.fn();
    setup({
      products: () => json({ items: [product()], nextCursor: null }),
      balances: () => json({ items: [balance({ quantity: '5' })], nextCursor: null }),
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={onAdd} />);
    const input = await screen.findByRole('combobox');
    const option = await screen.findByRole('option', { name: /Kem dưỡng/ });

    fireEvent.click(option);
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: P1 }), 5);
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it('exposes combobox/listbox ARIA wiring and a live result count', async () => {
    setup({
      products: () =>
        json({
          items: [product(), product({ id: P2, code: 'SP02', name: 'Serum' })],
          nextCursor: null,
        }),
      balances: () =>
        json({
          items: [
            balance({ productId: P1, quantity: '5' }),
            balance({ productId: P2, quantity: '3', lotCode: 'L2' }),
          ],
          nextCursor: null,
        }),
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={vi.fn()} />);
    const input = await screen.findByRole('combobox');
    const listbox = await screen.findByRole('listbox', { name: 'Sản phẩm' });
    expect(input.getAttribute('aria-controls')).toBe(listbox.id);
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
    const options = await within(listbox).findAllByRole('option');
    await waitFor(() => expect(input.getAttribute('aria-expanded')).toBe('true'));
    expect(options).toHaveLength(2);
    expect(options[0]!.textContent).toContain('Kem dưỡng');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0]!.id);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1]!.id);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('2 kết quả'));
  });

  it('shows a warning and reads no balances when the branch has no default warehouse', async () => {
    const calls = setup({
      warehouses: () => json({ items: [warehouse({ isDefault: false })], nextCursor: null }),
      products: () => json({ items: [product()], nextCursor: null }),
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={vi.fn()} />);

    await screen.findByText(/Cơ sở này chưa có kho mặc định/);
    expect(balanceCalls(calls)).toHaveLength(0);
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('shows a danger notice on balance failure and retries by refetching inventory', async () => {
    let fail = true;
    const calls = setup({
      products: () => json({ items: [product()], nextCursor: null }),
      balances: () =>
        fail
          ? problem(500, 'INTERNAL')
          : json({ items: [balance({ quantity: '5' })], nextCursor: null }),
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={vi.fn()} />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Chưa tải được danh sách.');
    const before = balanceCalls(calls).length;
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByRole('option', { name: /Kem dưỡng/ });
    expect(balanceCalls(calls).length).toBeGreaterThan(before);
  });

  it('loads the second products page from "Xem thêm sản phẩm"', async () => {
    setup({
      products: (call) => {
        const cursor = new URLSearchParams(call.search).get('cursor');
        if (!cursor) {
          return json({ items: [product()], nextCursor: 'page-2' });
        }
        return json({
          items: [product({ id: P2, code: 'SP02', name: 'Serum' })],
          nextCursor: null,
        });
      },
      balances: () =>
        json({
          items: [
            balance({ productId: P1, quantity: '5' }),
            balance({ productId: P2, quantity: '2', lotCode: 'L2' }),
          ],
          nextCursor: null,
        }),
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={vi.fn()} />);
    await screen.findByRole('option', { name: /Kem dưỡng/ });
    expect(screen.queryByRole('option', { name: /Serum/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Xem thêm sản phẩm' }));
    const serum = await screen.findByRole('option', { name: /Serum/ });
    expect(serum.textContent).toContain('Còn 2');
    expect(screen.queryByRole('button', { name: 'Xem thêm sản phẩm' })).toBeNull();
  });

  it('shows the truncated notice when balances hit the page cap', async () => {
    setup({
      products: () => json({ items: [product()], nextCursor: null }),
      balances: (call) => {
        const cursor = new URLSearchParams(call.search).get('cursor');
        const page = cursor ? Number(cursor.replace('page-', '')) : 1;
        return json({
          items: page === 1 ? [balance({ quantity: '1' })] : [],
          nextCursor: `page-${page + 1}`,
        });
      },
    });
    renderScreen(<ProductBrowser branchId={BRANCH} onAdd={vi.fn()} />);
    await screen.findByText(/Chỉ hiển thị một phần tồn kho/, undefined, { timeout: 5000 });
    expect(MAX_BALANCE_PAGES).toBeGreaterThan(0);
  });
});

describe('ServiceBrowser', () => {
  it('lists services, filters by name and shows "Nhập giá" for a null price', async () => {
    setup({
      services: () =>
        json({
          items: [service(), service({ id: S2, name: 'Massage 90', priceVnd: null })],
        }),
    });
    renderScreen(<ServiceBrowser onAdd={vi.fn()} />);

    const peel = await screen.findByRole('option', { name: /Peel da/ });
    expect(peel.textContent).toContain('300.000đ');
    const massage = screen.getByRole('option', { name: /Massage 90/ });
    expect(massage.textContent).toContain('Nhập giá');
    expect(screen.getByRole('listbox', { name: 'Dịch vụ' })).toBeTruthy();

    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'PEEL' } });
    expect(await screen.findByRole('option', { name: /Peel da/ })).toBeTruthy();
    expect(screen.queryByRole('option', { name: /Massage 90/ })).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('1 kết quả');
  });

  it('adds the first match with Enter and adds on click', async () => {
    const onAdd = vi.fn();
    setup({
      services: () =>
        json({
          items: [service(), service({ id: S2, name: 'Massage 90', priceVnd: null })],
        }),
    });
    renderScreen(<ServiceBrowser onAdd={onAdd} />);
    const input = (await screen.findByRole('combobox')) as HTMLInputElement;
    await screen.findByRole('option', { name: /Peel da/ });
    input.focus();

    fireEvent.change(input, { target: { value: 'peel' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledWith({ id: S1, name: 'Peel da', priceVnd: 300_000 });
    expect(input.value).toBe('');

    onAdd.mockClear();
    const massage = await screen.findByRole('option', { name: /Massage 90/ });
    fireEvent.click(massage);
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledWith({ id: S2, name: 'Massage 90', priceVnd: null });
  });

  it('shows an error notice when services fail to load', async () => {
    setup({ services: () => problem(500, 'INTERNAL') });
    renderScreen(<ServiceBrowser onAdd={vi.fn()} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Chưa tải được danh sách.');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });
});
