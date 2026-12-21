// @vitest-environment jsdom
import type { StockBalance } from '@spamkt/shared';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/kho/ton/page';
import type { operations } from '../lib/api/schema';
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
  polyfillDialog,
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
  imageUrl: null,
  hasImage: false,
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
type Settings = operations['getInventorySettings']['responses'][200]['content']['application/json'];
type MinPage = operations['listMinLevels']['responses'][200]['content']['application/json'];
type AlertPage = operations['listInventoryAlerts']['responses'][200]['content']['application/json'];
const stockSettings: Settings = {
  autoDeductEnabled: false,
  autoDeductEnabledAt: null,
  expiryAlertDays: 30,
  requireSecondApprover: false,
  version: 0,
};
const minimum: MinPage['items'][number] = {
  warehouseId: warehouse.id,
  productId: product.id,
  productCode: product.code,
  productName: product.name,
  baseUnit: product.baseUnit,
  minQuantity: '10.000',
  version: 3,
};
const emptyAlerts: AlertPage = {
  items: [],
  nextCursor: null,
  counts: { lowStock: 0, expiring: 0, expired: 0, pendingIssues: 0 },
};
function setup(
  options: {
    me?: Me;
    list?: (call: Call) => Response | Promise<Response>;
    warehouses?: (call: Call) => Response;
    products?: (call: Call) => Response;
    settings?: (call: Call) => Response | Promise<Response>;
    levels?: (call: Call) => Response | Promise<Response>;
    alerts?: (call: Call) => Response | Promise<Response>;
    write?: (call: Call) => Response | Promise<Response>;
  } = {},
) {
  return mockApi((call) => {
    if (call.path === '/me') return json(options.me ?? owner);
    if (call.method !== 'GET') return options.write?.(call);
    if (call.path === '/inventory/settings') return options.settings?.(call) ?? json(stockSettings);
    if (call.path === '/inventory/min-levels')
      return options.levels?.(call) ?? json({ items: [], nextCursor: null } satisfies MinPage);
    if (call.path === '/inventory/alerts') return options.alerts?.(call) ?? json(emptyAlerts);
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
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('configured stock expiry on the real page', () => {
  it.each([
    [7, '2026-12-14', 'Đủ hàng'],
    [180, '2027-02-02', 'Sắp hết hạn'],
  ] as const)(
    'uses the configured expiry threshold instead of the 30-day default (%s)',
    async (expiryAlertDays, expiryDate, expected) => {
      // Freeze Date only: network, React Query and Testing Library keep real timers.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-03T17:30:00Z'));
      const calls = setup({
        settings: () => json({ ...stockSettings, expiryAlertDays } satisfies Settings),
        list: () => page([{ ...balance, lotCode: 'CONFIGURED', expiryDate }]),
      });
      renderScreen(<Page />);
      await loaded();
      const desktop = table();
      const mobile = within(screen.getByRole('list', { name: 'Danh sách tồn kho' }));
      // These badge assertions are the intended RED, before request/count assertions.
      expect(await desktop.findByText(expected)).toBeTruthy();
      expect(mobile.getByText(expected)).toBeTruthy();
      expect(desktop.queryByText(expected === 'Đủ hàng' ? 'Sắp hết hạn' : 'Đủ hàng')).toBeNull();
      expect(mobile.queryByText(expected === 'Đủ hàng' ? 'Sắp hết hạn' : 'Đủ hàng')).toBeNull();
      expect(calls.filter((call) => call.path === '/inventory/settings').length).toBeGreaterThan(0);
      expect(calls.every((call) => call.method === 'GET')).toBe(true);
    },
  );

  it.each(['pending', 'error'] as const)(
    'retains balances and announces %s settings without silently using 30 days',
    async (state) => {
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      setup({
        settings: async () => {
          if (state === 'pending') await ready;
          return problem(503, 'SERVICE_UNAVAILABLE');
        },
        list: () => page([{ ...balance, lotCode: 'RETAINED', expiryDate: '2026-12-14' }]),
      });
      renderScreen(<Page />);
      await loaded();
      expect(table().getByText('RETAINED')).toBeTruthy();
      expect(table().queryByText('Sắp hết hạn')).toBeNull();
      expect(await screen.findByText(/(?:đang tải|chưa tải|không tải).*cấu hình/i)).toBeTruthy();
      await act(async () => release());
    },
  );

  it('shows the cost column only with inventory.cost_view and renders recorded costs', async () => {
    const costOwner: Me = {
      ...owner,
      permissions: { ...owner.permissions, 'inventory.cost_view': ALL },
    };
    setup({
      me: costOwner,
      list: () =>
        page([
          { ...balance, unitCostVnd: 12000 },
          { ...balance, lotCode: 'NO-COST', expiryDate: null, unitCostVnd: null },
        ]),
    });
    renderScreen(<Page />);
    await loaded();
    expect(await table().findByRole('columnheader', { name: 'Giá vốn' })).toBeTruthy();
    expect(table().getByText('12.000đ')).toBeTruthy();
    cleanup();

    setup({ me: owner, list: () => page([{ ...balance, unitCostVnd: 12000 }]) });
    renderScreen(<Page />);
    await loaded();
    expect(table().queryByRole('columnheader', { name: 'Giá vốn' })).toBeNull();
  });

  it('retains the document-creation action and opens its real dialog', async () => {
    polyfillDialog();
    const calls = setup();
    const user = userEvent.setup();
    renderScreen(<Page />);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Lập phiếu' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });
});

describe('stock and configured minimum integration', () => {
  it('repeats a pair minimum across lots, uses server aggregate low stock, and keeps expiry independent', async () => {
    const calls = setup({
      list: () =>
        page([
          { ...balance, quantity: '2.000', lotCode: 'EXPIRED', expiryDate: '2000-01-01' },
          { ...balance, quantity: '3.000', lotCode: 'FUTURE', expiryDate: '2999-01-01' },
        ]),
      levels: () => json({ items: [minimum], nextCursor: null } satisfies MinPage),
      alerts: () =>
        json({
          ...emptyAlerts,
          items: [{ ...minimum, kind: 'low_stock', quantity: '5.000' }],
          counts: { ...emptyAlerts.counts, lowStock: 1 },
        } satisfies AlertPage),
    });
    renderScreen(<Page />);
    await loaded();
    for (const layout of [
      screen.getByRole('table', { name: 'Danh sách tồn kho' }),
      screen.getByRole('list', { name: 'Danh sách tồn kho' }),
    ]) {
      const view = within(layout);
      expect(await view.findAllByText(/Dưới mức tối thiểu/i)).toHaveLength(2);
      expect(view.getAllByText('10 ml')).toHaveLength(2);
      expect(view.getByText('Hết hạn')).toBeTruthy();
      expect(view.getByText('Đủ hàng')).toBeTruthy();
    }
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it.each(['10.000', '0.000'])(
    'does not infer low stock from a single lot when the server reports no alert (minimum %s)',
    async (minQuantity) => {
      setup({
        list: () =>
          page([
            { ...balance, quantity: '1.000', lotCode: 'ONE' },
            { ...balance, quantity: '9.000', lotCode: 'NINE' },
          ]),
        levels: () =>
          json({ items: [{ ...minimum, minQuantity }], nextCursor: null } satisfies MinPage),
      });
      renderScreen(<Page />);
      await loaded();
      expect(await table().findByRole('columnheader', { name: /tối thiểu/i })).toBeTruthy();
      expect(table().queryByText(/Dưới mức tối thiểu/i)).toBeNull();
    },
  );

  it('consumes every minimum and low-stock cursor before showing an unstocked zero', async () => {
    const calls = setup({
      list: () => page([]),
      levels: (call) =>
        json({
          items: new URLSearchParams(call.search).has('cursor') ? [minimum] : [],
          nextCursor: new URLSearchParams(call.search).has('cursor') ? null : 'min-2',
        } satisfies MinPage),
      alerts: (call) =>
        json({
          ...emptyAlerts,
          nextCursor: new URLSearchParams(call.search).has('cursor') ? null : 'alert-2',
        } satisfies AlertPage),
    });
    renderScreen(<Page />);
    await screen.findByRole('table', { name: 'Danh sách tồn kho' });
    expect(await table().findByText('0 ml')).toBeTruthy();
    expect(table().getByText(product.name)).toBeTruthy();
    expect(table().getByText('10 ml')).toBeTruthy();
    for (const [path, cursor] of [
      ['/inventory/min-levels', 'min-2'],
      ['/inventory/alerts', 'alert-2'],
    ]) {
      expect(
        calls.some(
          (call) => call.path === path && new URLSearchParams(call.search).get('cursor') === cursor,
        ),
      ).toBe(true);
    }
  });

  it.each(['balance cursor', 'minimum cursor', 'minimum error', 'low-stock pending'] as const)(
    'withholds false zero balances while %s is incomplete',
    async (incomplete) => {
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      setup({
        list: (call) =>
          incomplete === 'balance cursor' && new URLSearchParams(call.search).has('cursor')
            ? ready.then(() => page([balance]))
            : page([balance], incomplete === 'balance cursor' ? 'b2' : null),
        levels: async (call) => {
          if (incomplete === 'minimum error') return problem(503, 'SERVICE_UNAVAILABLE');
          if (incomplete === 'minimum cursor' && new URLSearchParams(call.search).has('cursor'))
            await ready;
          return json({
            items: [{ ...minimum, productId: uid(61), productName: 'Chưa nhập' }],
            nextCursor:
              incomplete === 'minimum cursor' && !new URLSearchParams(call.search).has('cursor')
                ? 'm2'
                : null,
          } satisfies MinPage);
        },
        alerts: async () => {
          if (incomplete === 'low-stock pending') await ready;
          return json(emptyAlerts);
        },
      });
      renderScreen(<Page />);
      await loaded();
      expect(table().queryByText('0 ml')).toBeNull();
      expect(table().getByText('LOT-OLD')).toBeTruthy();
      await act(async () => release());
    },
  );

  it('edits a pair minimum inline once and refreshes every lot of that pair without stock writes', async () => {
    polyfillDialog();
    let stored: MinPage['items'] = [minimum];
    const calls = setup({
      list: () =>
        page([
          { ...balance, quantity: '2.000', lotCode: 'PAIR-A', expiryDate: null },
          { ...balance, quantity: '3.000', lotCode: 'PAIR-B', expiryDate: null },
        ]),
      levels: () => json({ items: stored, nextCursor: null } satisfies MinPage),
      write: () => {
        stored = [{ ...minimum, minQuantity: '12.000', version: 4 }];
        return json({ items: stored, removedProductIds: [] });
      },
    });
    const user = userEvent.setup();
    renderScreen(<Page />);
    await loaded();
    expect(await table().findAllByText('10 ml')).toHaveLength(2);
    const edits = table().getAllByRole('button', {
      name: new RegExp(`Sửa mức tối thiểu.*${product.name}`, 'i'),
    });
    await user.click(edits[0]!);
    const editor = within(await screen.findByRole('dialog', { name: /mức tối thiểu/i }));
    const input = editor.getByLabelText(/(?:số lượng|mức) tối thiểu/i);
    await user.clear(input);
    await user.type(input, '12');
    await user.click(editor.getByRole('button', { name: /^Lưu(?: mức tối thiểu)?$/i }));
    await waitFor(() => expect(calls.filter((call) => call.method !== 'GET')).toHaveLength(1));
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([
      {
        method: 'PUT',
        path: '/inventory/min-levels',
        search: '',
        body: {
          warehouseId: warehouse.id,
          levels: [{ productId: product.id, minQuantity: '12.000', expectedVersion: 3 }],
        },
      },
    ]);
    expect(await table().findAllByText('12 ml')).toHaveLength(2);
    expect(table().queryByText('10 ml')).toBeNull();
  });

  it('deduplicates overlapping late real lots and preserves applied filter inputs on refresh', async () => {
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    setup({
      list: (call) =>
        new URLSearchParams(call.search).has('cursor')
          ? page([balance, { ...balance, lotCode: 'NEXT' }])
          : page([balance], 'b2'),
      levels: () => json({ items: [minimum], nextCursor: null } satisfies MinPage),
    });
    renderScreen(<Page />, client);
    await loaded();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Kho' }), warehouse.id);
    await user.click(screen.getByRole('button', { name: 'Xem thêm' }));
    expect(await table().findByText('NEXT')).toBeTruthy();
    expect(table().getAllByText('LOT-OLD')).toHaveLength(1);
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['inventory'] });
    });
    expect((screen.getByRole('combobox', { name: 'Kho' }) as HTMLSelectElement).value).toBe(
      warehouse.id,
    );
    expect(table().getAllByText('LOT-OLD')).toHaveLength(1);
    expect(table().queryByText('0 ml')).toBeNull();
  });
});

describe('inventory stock', () => {
  it('keeps owner filters on one row from the desktop breakpoint', async () => {
    setup({ me: owner });
    renderScreen(<Page />);
    await loaded();
    const form = screen.getByRole('search', { name: 'Bộ lọc tồn kho' });
    for (const className of ['grid', 'lg:flex', 'lg:flex-nowrap', 'lg:items-end']) {
      expect(form.classList.contains(className)).toBe(true);
    }
    expect(form.classList.contains('flex')).toBe(false);
    expect(form.querySelectorAll('select')).toHaveLength(1);
    expect(form.querySelectorAll('input[role="combobox"]')).toHaveLength(1);
    expect(within(form).getByRole('combobox', { name: 'Sản phẩm' })).toBeTruthy();
    expect(within(form).queryByRole('button', { name: 'Áp dụng' })).toBeNull();
  });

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

  it('applies warehouse and product filters immediately and retains them for the next cursor', async () => {
    const user = userEvent.setup();
    const calls = setup({
      list: (call) =>
        new URLSearchParams(call.search).has('cursor')
          ? page([{ ...balance, lotCode: 'LOT-NEXT' }])
          : page([balance], 'c1'),
    });
    renderScreen(<Page />);
    await loaded();
    expect(params(lists(calls)[0]!)).toEqual({ limit: '50' });
    await user.click(screen.getByRole('combobox', { name: 'Sản phẩm' }));
    await user.click(
      await screen.findByRole('option', { name: `${product.code} · ${product.name}` }),
    );
    await waitFor(() =>
      expect(params(lists(calls)[1]!)).toEqual({ limit: '50', productId: product.id }),
    );
    await user.selectOptions(screen.getByRole('combobox', { name: 'Kho' }), warehouse.id);
    await waitFor(() =>
      expect(params(lists(calls)[2]!)).toEqual({
        limit: '50',
        warehouseId: warehouse.id,
        productId: product.id,
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Bỏ chọn sản phẩm' }));
    await waitFor(() =>
      expect(params(lists(calls)[3]!)).toEqual({ limit: '50', warehouseId: warehouse.id }),
    );
    await user.click(screen.getByRole('combobox', { name: 'Sản phẩm' }));
    await user.click(
      await screen.findByRole('option', { name: `${product.code} · ${product.name}` }),
    );
    await waitFor(() =>
      expect(params(lists(calls)[4]!)).toEqual({
        limit: '50',
        warehouseId: warehouse.id,
        productId: product.id,
      }),
    );
    await user.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    await waitFor(() =>
      expect(params(lists(calls)[5]!)).toEqual({
        limit: '50',
        warehouseId: warehouse.id,
        productId: product.id,
        cursor: 'c1',
      }),
    );
    expect(await table().findByText('LOT-NEXT')).toBeTruthy();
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
    expect(await screen.findByText('Không có kết quả phù hợp.')).toBeTruthy();
    expect(params(lists(calls)[1]!)).toEqual({ limit: '50', warehouseId: warehouse.id });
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
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Xem thêm']);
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

  it('searches all products, keeps the selected product when absent, and clears back to all', async () => {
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
    const combo = screen.getByRole('combobox', { name: 'Sản phẩm' });
    await user.click(combo);
    await user.click(
      await screen.findByRole('option', { name: `${product.code} · ${product.name}` }),
    );
    await waitFor(() =>
      expect(params(lists(calls)[1]!)).toEqual({ limit: '50', productId: product.id }),
    );
    await user.click(combo);
    await user.type(combo, 'khác');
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
    const kept = await screen.findByRole('option', {
      name: `${product.code} · ${product.name}`,
    });
    expect(kept.getAttribute('aria-selected')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Bỏ chọn sản phẩm' }));
    await waitFor(() => expect(params(lists(calls)[2]!)).toEqual({ limit: '50' }));
    expect((combo as HTMLInputElement).placeholder).toBe('Tất cả sản phẩm');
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
