// @vitest-environment jsdom
import type { StockBalance } from '@spamkt/shared';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/kho/ton/page';
import { localDate } from '../lib/appointments/model';
import type { Me } from '../lib/auth/use-me';
import type { Product } from '../lib/inventory/products';
import { displayQuantity, expiryStatus, useStockBalances } from '../lib/inventory/stock';
import type { Warehouse } from '../lib/inventory/warehouses';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('next/navigation', () => ({ usePathname: () => '/kho/ton' }));

describe('stock formatting', () => {
  it.each([
    [null, 'ok'],
    ['2026-12-02', 'expired'],
    ['2026-12-03', 'expiring'],
    ['2027-01-02', 'expiring'],
    ['2027-01-03', 'ok'],
  ] as const)('classifies expiry %s as %s', (expiry, expected) => {
    expect(expiryStatus(expiry, '2026-12-03')).toBe(expected);
  });

  it.each([
    ['1234.500', '1.234,5'],
    ['12.000', '12'],
    ['-0.250', '-0,25'],
    ['0.000', '0'],
    ['12345678901234567890.001000', '12.345.678.901.234.567.890,001'],
  ])('displays %s as %s without losing precision', (quantity, expected) => {
    expect(displayQuantity(quantity)).toBe(expected);
  });

  it.each([
    ['2028-03-01', '2028-02-29', 1, 'expiring'],
    ['2028-03-02', '2028-02-29', 1, 'ok'],
    ['2026-12-04', '2026-12-03', 0, 'ok'],
  ] as const)('uses UTC calendar days for %s', (expiry, today, days, expected) => {
    expect(expiryStatus(expiry, today, days)).toBe(expected);
  });
});

const ALL = { all: true, branchIds: [], own: false, assigned: false };
const owner: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { ...ownerMe.memberships[0]!.role, systemKey: 'owner' } }],
  permissions: { 'inventory.view': ALL, 'inventory.manage': ALL },
};
const viewOnly: Me = { ...owner, isOwner: false, permissions: { 'inventory.view': ALL } };
const warehouse: Warehouse = {
  id: uid(40),
  name: 'Kho Q1',
  branchId: uid(2),
  isDefault: true,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const central: Warehouse = { ...warehouse, id: uid(41), name: 'Kho tổng', branchId: null };
const product: Product = {
  id: uid(60),
  code: 'SP-01',
  name: 'Tinh chất A',
  kind: 'consumable',
  baseUnit: 'ml',
  category: null,
  status: 'active',
  archivedAt: null,
  version: 1,
  units: [],
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const balance: StockBalance = {
  warehouseId: warehouse.id,
  productId: product.id,
  productCode: product.code,
  productName: product.name,
  baseUnit: product.baseUnit,
  lotCode: 'LOT-OLD',
  expiryDate: '2000-01-01',
  quantity: '1234.500',
  updatedAt: '2026-12-01T00:00:00Z',
};
function rows(): StockBalance[] {
  const today = localDate(new Date().toISOString());
  const soon = new Date(`${today}T00:00:00Z`);
  soon.setUTCDate(soon.getUTCDate() + 10);
  return [
    balance,
    { ...balance, lotCode: 'LOT-SOON', expiryDate: soon.toISOString().slice(0, 10) },
    { ...balance, lotCode: null, expiryDate: '2999-12-31' },
  ];
}
const page = (items: StockBalance[] = rows(), nextCursor: string | null = null) =>
  json({ items, nextCursor });
function setup(
  options: {
    me?: Me;
    list?: (call: Call) => Response | Promise<Response>;
    warehouses?: (call: Call) => Response;
    products?: (call: Call) => Response;
  } = {},
) {
  return mockApi((call) => {
    if (call.path === '/me') return json(options.me ?? owner);
    if (call.path === '/inventory/warehouses') {
      if (new URLSearchParams(call.search).get('limit') === '1')
        return json({ items: [warehouse], nextCursor: null });
      return options.warehouses?.(call) ?? json({ items: [warehouse, central], nextCursor: null });
    }
    if (call.path === '/inventory/products')
      return options.products?.(call) ?? json({ items: [product], nextCursor: null });
    if (call.path === '/inventory/balances') return options.list?.(call) ?? page();
    return undefined;
  });
}
const lists = (calls: Call[]) => calls.filter((call) => call.path === '/inventory/balances');
const params = (call: Call) => Object.fromEntries(new URLSearchParams(call.search));
const table = () => within(screen.getByRole('table', { name: 'Danh sách tồn kho' }));
async function loaded() {
  await screen.findByRole('table', { name: 'Danh sách tồn kho' });
  await screen.findByRole('option', { name: warehouse.name });
  await screen.findByRole('option', { name: `${product.code} · ${product.name}` });
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('inventory stock', () => {
  it('renders lot expiry, exact quantities and the stock navigation link', async () => {
    const calls = setup();
    renderScreen(<Page />);
    await loaded();
    for (const status of ['Hết hạn', 'Sắp hết hạn', 'Đủ hàng']) {
      expect(table().getByText(status)).toBeTruthy();
      expect(
        within(screen.getByRole('list', { name: 'Danh sách tồn kho' })).getByText(status),
      ).toBeTruthy();
    }
    expect(table().getByText('—')).toBeTruthy();
    expect(table().getAllByText('1.234,5 ml')).toHaveLength(3);
    expect(table().getAllByText(warehouse.name)).toHaveLength(3);
    expect(table().getAllByText(product.name)).toHaveLength(3);
    expect(table().getAllByText(product.code)).toHaveLength(3);
    expect(screen.getByRole('link', { name: 'Tồn kho' }).getAttribute('href')).toBe('/kho/ton');
    expect(params(lists(calls)[0]!)).toEqual({ limit: '50' });
    expect(screen.getByRole('note').textContent).toContain('không sửa trực tiếp số tồn');
  });

  it('applies warehouse and product filters and retains them for the next cursor', async () => {
    const user = userEvent.setup();
    const calls = setup({
      list: (call) =>
        new URLSearchParams(call.search).has('cursor')
          ? page([{ ...balance, lotCode: 'LOT-NEXT' }])
          : page([balance], 'c1'),
    });
    renderScreen(<Page />);
    await loaded();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Kho' }), warehouse.id);
    expect(lists(calls)).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await waitFor(() =>
      expect(params(lists(calls)[1]!)).toEqual({ limit: '50', warehouseId: warehouse.id }),
    );
    await user.selectOptions(screen.getByRole('combobox', { name: 'Sản phẩm' }), product.id);
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await waitFor(() =>
      expect(params(lists(calls)[2]!)).toEqual({
        limit: '50',
        warehouseId: warehouse.id,
        productId: product.id,
      }),
    );
    await user.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    await waitFor(() =>
      expect(params(lists(calls)[3]!)).toEqual({
        limit: '50',
        warehouseId: warehouse.id,
        productId: product.id,
        cursor: 'c1',
      }),
    );
    expect(table().getByText('LOT-NEXT')).toBeTruthy();
  });

  it('shows an empty state before any receipt', async () => {
    setup({ list: () => page([]) });
    renderScreen(<Page />);
    expect(await screen.findByText('Chưa có tồn kho')).toBeTruthy();
    expect(screen.getByText('Tồn kho xuất hiện sau khi có phiếu nhập.')).toBeTruthy();
  });

  it('clears a filtered empty state back to an unfiltered request', async () => {
    const user = userEvent.setup();
    const calls = setup({
      list: (call) => (new URLSearchParams(call.search).has('warehouseId') ? page([]) : page()),
    });
    renderScreen(<Page />);
    await loaded();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Kho' }), warehouse.id);
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    expect(await screen.findByText('Không có kết quả phù hợp.')).toBeTruthy();
    await user.click(screen.getAllByRole('button', { name: 'Xóa bộ lọc' })[1]!);
    await waitFor(() => expect(lists(calls)).toHaveLength(3));
    expect(params(lists(calls)[2]!)).toEqual({ limit: '50' });
    expect((screen.getByRole('combobox', { name: 'Kho' }) as HTMLSelectElement).value).toBe('');
    await loaded();
  });

  it('offers only filter and pagination buttons to inventory viewers', async () => {
    const calls = setup({ me: viewOnly, list: () => page([balance], 'c1') });
    renderScreen(<Page />);
    await loaded();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Áp dụng',
      'Xóa bộ lọc',
      'Xem thêm',
    ]);
    expect(screen.queryByText(/Bán/)).toBeNull();
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('lists only warehouses returned for a branch manager', async () => {
    const branchScope = { ...ALL, all: false, branchIds: [uid(2)] };
    setup({
      me: {
        ...managerMe,
        memberships: managerMe.memberships.map((membership) => ({
          ...membership,
          role: { ...membership.role, systemKey: 'manager' as const },
        })),
        permissions: { 'inventory.view': branchScope, 'inventory.manage': branchScope },
      },
      warehouses: () => json({ items: [warehouse], nextCursor: null }),
      list: () => page([balance]),
    });
    renderScreen(<Page />);
    await loaded();
    const select = within(screen.getByRole('combobox', { name: 'Kho' }));
    expect(select.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Tất cả kho trong phạm vi',
      warehouse.name,
    ]);
    expect(select.queryByRole('option', { name: 'Kho tổng' })).toBeNull();
    expect(select.getByRole('group', { name: 'Cơ sở Q1' })).toBeTruthy();
  });

  it('loads all warehouse pages and groups central, branch and archived warehouses', async () => {
    const old: Warehouse = {
      ...warehouse,
      id: uid(42),
      name: 'Kho cũ',
      branchId: uid(99),
      status: 'archived',
    };
    const calls = setup({
      warehouses: (call) =>
        new URLSearchParams(call.search).has('cursor')
          ? json({ items: [central, old], nextCursor: null })
          : json({ items: [warehouse], nextCursor: 'w1' }),
    });
    renderScreen(<Page />);
    await loaded();
    const select = within(screen.getByRole('combobox', { name: 'Kho' }));
    expect(await select.findByRole('option', { name: 'Kho cũ (Đã lưu trữ)' })).toBeTruthy();
    expect(select.getByRole('group', { name: 'Kho tổng' })).toBeTruthy();
    expect(select.getByRole('group', { name: 'Cơ sở' })).toBeTruthy();
    expect(calls.filter((call) => call.path === '/inventory/warehouses').map(params)).toEqual([
      { limit: '1' },
      { limit: '50', status: 'all' },
      { limit: '50', status: 'all', cursor: 'w1' },
    ]);
  });

  it('searches all products and keeps the selected product when absent from results', async () => {
    const user = userEvent.setup();
    const calls = setup({
      products: (call) =>
        json({
          items: new URLSearchParams(call.search).has('q') ? [] : [product],
          nextCursor: null,
        }),
    });
    renderScreen(<Page />);
    await loaded();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Sản phẩm' }), product.id);
    await user.type(screen.getByRole('searchbox', { name: 'Tìm sản phẩm' }), 'khác');
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.path === '/inventory/products' &&
            params(call).q === 'khác' &&
            params(call).status === 'all',
        ),
      ).toBe(true),
    );
    expect(screen.getByRole('option', { name: `${product.code} · ${product.name}` })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await waitFor(() =>
      expect(params(lists(calls)[1]!)).toEqual({ limit: '50', productId: product.id }),
    );
  });

  it('shows a labeled skeleton while balances are pending', async () => {
    let resolve!: (response: Response) => void;
    const pending = new Promise<Response>((done) => {
      resolve = done;
    });
    setup({ list: () => pending });
    renderScreen(<Page />);
    expect(await screen.findByRole('status', { name: 'Đang tải tồn kho…' })).toBeTruthy();
    resolve(page());
    await loaded();
  });

  it('shows a translated error and retries the same request', async () => {
    const user = userEvent.setup();
    let fail = true;
    const calls = setup({ list: () => (fail ? problem(500, 'INTERNAL_ERROR') : page()) });
    renderScreen(<Page />);
    expect((await screen.findByRole('alert')).textContent).toContain('Không tải được dữ liệu.');
    expect(lists(calls)).toHaveLength(1);
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Thử lại' }));
    await loaded();
    expect(params(lists(calls)[1]!)).toEqual({ limit: '50' });
  });

  it('shows em dashes and an ok status for a balance without lot or expiry', async () => {
    setup({ list: () => page([{ ...balance, lotCode: null, expiryDate: null }]) });
    renderScreen(<Page />);
    await loaded();
    expect(table().getAllByText('—')).toHaveLength(2);
    expect(table().getByText('Đủ hàng')).toBeTruthy();
  });
});

function BalanceProbe() {
  const [enabled, setEnabled] = useState(false);
  const list = useStockBalances({ lotCode: '' }, { enabled });
  return (
    <>
      <button onClick={() => setEnabled(true)}>Enable</button>
      {list.data ? <p>Loaded</p> : null}
    </>
  );
}

it('defers disabled stock queries and preserves an empty lotCode filter', async () => {
  const user = userEvent.setup();
  const calls = setup();
  renderScreen(<BalanceProbe />);
  expect(lists(calls)).toHaveLength(0);
  await user.click(screen.getByRole('button', { name: 'Enable' }));
  await screen.findByText('Loaded');
  expect(params(lists(calls)[0]!)).toEqual({ limit: '50', lotCode: '' });
});
