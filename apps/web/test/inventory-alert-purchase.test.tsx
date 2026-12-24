// @vitest-environment jsdom
// Low-stock alert → purchase-order draft (S8-16c AC11, AC15), using the real pages and dialog.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AlertsPage from '../app/(main)/(app)/kho/canh-bao/page';
import OrdersPage from '../app/(main)/(app)/kho/don-dat-hang/page';
import type { components, operations } from '../lib/api/schema';
import { useAuthSession } from '../lib/auth/auth-provider';
import type { Me } from '../lib/auth/use-me';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

async function loadAlertsPage(): Promise<ComponentType> {
  return AlertsPage;
}

const nav = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const cache = new Map<string, URLSearchParams>();
  const state = { pathname: '/kho/don-dat-hang', search: '' };
  const go = (href: string) => {
    const url = new URL(href, 'http://demo.spa.localhost');
    state.pathname = url.pathname;
    state.search = url.search.replace(/^\?/, '');
    for (const listener of listeners) listener();
  };
  return {
    state,
    go,
    reset(pathname: string, search = '') {
      state.pathname = pathname;
      state.search = search;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    params(search: string) {
      let params = cache.get(search);
      if (!params) {
        params = new URLSearchParams(search);
        cache.set(search, params);
      }
      return params;
    },
    router: {
      replace: vi.fn(go),
      push: vi.fn(go),
      refresh: vi.fn(),
      back: vi.fn(),
      forward: vi.fn(),
      prefetch: vi.fn(),
    },
  };
});
vi.mock('next/navigation', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    usePathname: () => useSyncExternalStore(nav.subscribe, () => nav.state.pathname),
    useSearchParams: () => nav.params(useSyncExternalStore(nav.subscribe, () => nav.state.search)),
    useRouter: () => nav.router,
  };
});

type AlertPage = operations['listInventoryAlerts']['responses'][200]['content']['application/json'];
type AlertItem = AlertPage['items'][number];
type Product = components['schemas']['ProductDto'];
type Supplier = components['schemas']['SupplierDto'];
type Warehouse = components['schemas']['WarehouseDto'];
type Scope = Me['permissions'][keyof Me['permissions']];

const A = uid(2);
const B = uid(3);
const scope = (overrides: Partial<Scope>): Scope => ({
  all: false,
  branchIds: [],
  assigned: false,
  own: false,
  ...overrides,
});
const meWith = (permissions: Me['permissions']): Me => ({
  ...ownerMe,
  isOwner: false,
  memberships: [{ branch: null, role: { id: uid(71), name: 'Vai trò kho', systemKey: null } }],
  permissions,
});
const grants = {
  all: meWith({ 'inventory.view': scope({ all: true }), 'inventory.manage': scope({ all: true }) }),
  branchA: meWith({
    'inventory.view': scope({ branchIds: [A] }),
    'inventory.manage': scope({ branchIds: [A] }),
  }),
  mixed: meWith({
    'inventory.view': scope({ all: true }),
    'inventory.manage': scope({ branchIds: [A] }),
  }),
  viewAll: meWith({ 'inventory.view': scope({ all: true }) }),
} satisfies Record<string, Me>;

const at = '2026-12-01T01:00:00Z';
const warehouse = (
  n: number,
  name: string,
  branchId: string | null,
  status: Warehouse['status'] = 'active',
): Warehouse => ({
  id: uid(n),
  name,
  branchId,
  isDefault: false,
  status,
  archivedAt: status === 'archived' ? at : null,
  version: 1,
  createdAt: at,
  updatedAt: at,
});
const wA = warehouse(20, 'Kho Q1', A);
const wB = warehouse(21, 'Kho Q3', B);
const wCentral = warehouse(22, 'Kho tổng', null);
const wArchived = warehouse(23, 'Kho cũ', A, 'archived');
const supplier: Supplier = {
  id: uid(10),
  name: 'Vật tư An Tâm',
  contactName: null,
  phoneE164: null,
  email: null,
  note: null,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: at,
  updatedAt: at,
};
// Valid UUID v7 ids beyond uid(99), lowercase like the server.
const pid = (n: number) => `0190b2c0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const product = (n: number, extra: Partial<Product> = {}): Product => ({
  id: pid(n),
  code: `VT${String(n).padStart(3, '0')}`,
  name: `Vật tư ${n}`,
  imageUrl: null,
  hasImage: false,
  category: null,
  kind: 'consumable',
  baseUnit: 'ml',
  units: [{ id: uid(80), name: 'Hộp', factor: '10.000000' }],
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: at,
  updatedAt: at,
  ...extra,
});
const lowAlert = (
  p: Product,
  quantity: string,
  minQuantity: string,
  warehouseId = wA.id,
): AlertItem => ({
  kind: 'low_stock',
  warehouseId,
  productId: p.id,
  productCode: p.code,
  productName: p.name,
  baseUnit: p.baseUnit,
  quantity,
  minQuantity,
});
const counts = { lowStock: 3, expiring: 1, expired: 0, pendingIssues: 0 };
const alertPage = (items: AlertItem[], nextCursor: string | null = null): AlertPage => ({
  counts,
  items,
  nextCursor,
});
const pages = <T,>(items: T[], call: Call, size = 50) => {
  const cursor = new URLSearchParams(call.search).get('cursor');
  const start = cursor ? Number(cursor.slice(1)) : 0;
  const next = start + size < items.length ? `c${start + size}` : null;
  return { items: items.slice(start, start + size), nextCursor: next };
};

type Server = {
  me: Me;
  products: Product[];
  alerts: (call: Call) => Response | Promise<Response>;
  write?: (call: Call) => Response | Promise<Response>;
};
function setup(server: Server) {
  return mockApi((call) => {
    if (call.path === '/me') return json(server.me);
    const query = new URLSearchParams(call.search);
    if (call.method === 'POST' && call.path === '/inventory/purchase-orders')
      return server.write?.(call) ?? problem(409, 'VERSION_CONFLICT');
    if (call.method !== 'GET') return problem(404, 'NOT_FOUND');
    if (call.path === '/inventory/warehouses')
      return json(
        query.get('limit') === '1'
          ? { items: [wA], nextCursor: null }
          : { items: [wA, wB, wCentral, wArchived], nextCursor: null },
      );
    if (call.path === '/inventory/suppliers') return json({ items: [supplier], nextCursor: null });
    if (call.path === '/inventory/products') return json(pages(server.products, call));
    if (call.path === '/inventory/alerts') return server.alerts(call);
    if (call.path === '/inventory/pending-issues') return json({ items: [], nextCursor: null });
    if (call.path === '/inventory/purchase-orders') return json({ items: [], nextCursor: null });
    if (call.path === '/inventory/settings')
      return json({
        autoDeductEnabled: false,
        autoDeductEnabledAt: null,
        expiryAlertDays: 30,
        requireSecondApprover: false,
        version: 1,
      });
    if (call.path === '/inventory/min-levels') return json({ items: [], nextCursor: null });
    return problem(404, 'NOT_FOUND');
  });
}
const q = (call: Call) => Object.fromEntries(new URLSearchParams(call.search));
const alertCalls = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === '/inventory/alerts');
const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET');
const prefillUrl = (warehouseId: string) => `from=low_stock&warehouseId=${warehouseId}`;
const draftDialog = () => screen.findByRole('dialog', { name: 'Tạo nháp đơn đặt hàng' });
const lineValues = (dialog: HTMLElement) =>
  within(dialog)
    .queryAllByRole('group', { name: /^Sản phẩm \d+$/ })
    .map((group) => ({
      productId: (within(group).getByRole('combobox', { name: 'Sản phẩm' }) as HTMLSelectElement)
        .value,
      unit: (within(group).getByRole('combobox', { name: 'Đơn vị đặt' }) as HTMLSelectElement)
        .value,
      quantity: (within(group).getByRole('textbox', { name: 'Số lượng đặt' }) as HTMLInputElement)
        .value,
    }));
const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });

beforeEach(() => {
  polyfillDialog();
  nav.reset('/kho/don-dat-hang');
  nav.router.replace.mockClear();
  nav.router.push.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('create-order links on the alerts screen', () => {
  const p1 = product(101);
  const lows = [
    lowAlert(p1, '1.000', '5.000', wA.id),
    lowAlert({ ...p1, code: 'VT-B' }, '1.000', '5.000', wB.id),
    lowAlert({ ...p1, code: 'VT-C' }, '1.000', '5.000', wCentral.id),
  ];
  const expiring: AlertItem = {
    kind: 'expiring',
    warehouseId: wA.id,
    productId: p1.id,
    productCode: 'VT-E',
    productName: p1.name,
    baseUnit: 'ml',
    quantity: '2.000',
    lotCode: 'L01',
    expiryDate: '2026-12-20',
    daysLeft: 15,
  };
  it.each([
    ['all', grants.all, [wA.id, wB.id, wCentral.id]],
    ['branchA', grants.branchA, [wA.id]],
    ['mixed', grants.mixed, [wA.id]],
    ['viewAll', grants.viewAll, []],
  ] as const)('offers only covered low-stock links for %s grants', async (_label, me, covered) => {
    nav.reset('/kho/canh-bao');
    setup({
      me,
      products: [p1],
      alerts: (call) =>
        json(
          alertPage(
            new URLSearchParams(call.search).get('kind') === 'expiring' ? [expiring] : lows,
          ),
        ),
    });
    const Page = await loadAlertsPage();
    renderScreen(<Page />);
    const region = await screen.findByRole('region', { name: 'Cảnh báo kho' });
    await waitFor(() => expect(within(region).getAllByRole('listitem')).toHaveLength(3));
    const hrefs = within(region)
      .queryAllByRole('link', { name: /Tạo đơn đặt hàng/ })
      .map((link) => link.getAttribute('href'));
    expect(hrefs).toEqual(
      covered.map((id) => `/kho/don-dat-hang?from=low_stock&warehouseId=${id}`),
    );
    await userEvent.click(screen.getByRole('tab', { name: /^Sắp hết hạn/ }));
    await within(region).findByText(/L01/);
    expect(within(region).queryAllByRole('link', { name: /Tạo đơn đặt hàng/ })).toEqual([]);
  });
});

describe('purchase-order draft from low-stock alerts', () => {
  const p1 = product(101);
  const p2 = product(102);
  const p3 = product(103);

  it('loads every alert and product page, then opens an unsaved draft with exact base-unit deficits', async () => {
    nav.reset('/kho/don-dat-hang', prefillUrl(wA.id));
    const calls = setup({
      me: grants.all,
      products: [p1, p2, ...Array.from({ length: 49 }, (_, i) => product(200 + i)), p3],
      alerts: (call) =>
        new URLSearchParams(call.search).get('cursor') === 'a2'
          ? json(alertPage([lowAlert(p3, '0.001', '99999999999.999')]))
          : json(
              alertPage([lowAlert(p1, '17.000', '20.000'), lowAlert(p2, '12.500', '12.501')], 'a2'),
            ),
    });
    renderScreen(<OrdersPage />);
    const dialog = await draftDialog();
    await waitFor(() => expect(lineValues(dialog)).toHaveLength(3));
    expect(lineValues(dialog)).toEqual([
      { productId: p1.id, unit: 'ml', quantity: '3,000' },
      { productId: p2.id, unit: 'ml', quantity: '0,001' },
      { productId: p3.id, unit: 'ml', quantity: '99999999999,998' },
    ]);
    expect(
      (within(dialog).getByRole('combobox', { name: 'Nhà cung cấp' }) as HTMLSelectElement).value,
    ).toBe('');
    expect(
      (within(dialog).getByRole('combobox', { name: 'Kho nhận' }) as HTMLSelectElement).value,
    ).toBe(wA.id);
    expect(alertCalls(calls).map(q)).toEqual([
      expect.objectContaining({ kind: 'low_stock', warehouseId: wA.id, limit: '50' }),
      expect.objectContaining({ kind: 'low_stock', warehouseId: wA.id, limit: '50', cursor: 'a2' }),
    ]);
    expect(
      calls.filter((c) => c.path === '/inventory/products').some((c) => q(c).cursor === 'c50'),
    ).toBe(true);
    expect(calls.filter((c) => /units/.test(c.path))).toEqual([]);
    expect(writes(calls)).toEqual([]);
  });

  it.each([
    ['a repeated cursor', 'repeat'],
    ['a failed page', 'fail'],
  ] as const)('never seeds a partial draft after %s', async (_label, mode) => {
    nav.reset('/kho/don-dat-hang', prefillUrl(wA.id));
    const calls = setup({
      me: grants.all,
      products: [p1, p2],
      alerts: (call) => {
        if (!new URLSearchParams(call.search).has('cursor'))
          return json(alertPage([lowAlert(p1, '17.000', '20.000')], 'a2'));
        return mode === 'repeat'
          ? json(alertPage([lowAlert(p2, '1.000', '2.000')], 'a2'))
          : problem(503, 'SERVICE_UNAVAILABLE');
      },
    });
    renderScreen(<OrdersPage />);
    await screen.findByRole('alert');
    await flush();
    const dialog = screen.queryByRole('dialog', { name: 'Tạo nháp đơn đặt hàng' });
    if (dialog)
      expect(
        lineValues(dialog).filter((line) => line.productId === p1.id || line.productId === p2.id),
      ).toEqual([]);
    expect(writes(calls)).toEqual([]);
  });

  it('deduplicates equivalent rows, reconciles conflicts from a fresh full read, and explains exclusions', async () => {
    nav.reset('/kho/don-dat-hang', prefillUrl(wA.id));
    const archived = product(104, { status: 'archived', archivedAt: at });
    const otherUnit = product(105, { baseUnit: 'chai' });
    const p6 = product(106);
    let pass = 0;
    const calls = setup({
      me: grants.all,
      products: [p1, p2, p3, archived, otherUnit, p6],
      alerts: (call) => {
        const second = new URLSearchParams(call.search).get('cursor') === 'a2';
        if (!second) pass += 1;
        // p1: the first full read disagrees with itself; the second agrees on 16/20.
        const p1First =
          pass === 1 ? lowAlert(p1, '17.000', '20.000') : lowAlert(p1, '16.000', '20.000');
        const p1Second = pass === 1 ? lowAlert(p1, '15.000', '20.000') : lowAlert(p1, '16', '20.0');
        return second
          ? json(
              alertPage([
                p1Second,
                { ...lowAlert(p2, '1', '3.5'), productId: p2.id.toUpperCase() },
                lowAlert(p3, '4.000', '4.000'),
                lowAlert(archived, '1.000', '2.000'),
                { ...lowAlert(otherUnit, '1.000', '2.000'), baseUnit: 'ml' },
              ]),
            )
          : json(
              alertPage(
                [p1First, lowAlert(p2, '1.000', '3.500'), lowAlert(p6, '0.000', '0.250')],
                'a2',
              ),
            );
      },
    });
    renderScreen(<OrdersPage />);
    const dialog = await draftDialog();
    await waitFor(() => expect(lineValues(dialog)).toHaveLength(3));
    // Never the first (3), last (5) or sum (8) of the conflicting snapshots.
    expect(lineValues(dialog)).toEqual([
      { productId: p1.id, unit: 'ml', quantity: '4,000' },
      { productId: p2.id, unit: 'ml', quantity: '2,500' },
      { productId: p6.id, unit: 'ml', quantity: '0,250' },
    ]);
    expect(alertCalls(calls).filter((c) => !q(c).cursor).length).toBeGreaterThanOrEqual(2);
    expect(dialog.textContent).toMatch(/3 sản phẩm/);
    expect(writes(calls)).toEqual([]);
  });

  it('omits a persistently conflicting product with an explanation', async () => {
    nav.reset('/kho/don-dat-hang', prefillUrl(wA.id));
    const calls = setup({
      me: grants.all,
      products: [p1, p2],
      alerts: (call) =>
        new URLSearchParams(call.search).get('cursor') === 'a2'
          ? json(alertPage([lowAlert(p1, '15.000', '20.000')]))
          : json(
              alertPage([lowAlert(p1, '17.000', '20.000'), lowAlert(p2, '1.000', '2.000')], 'a2'),
            ),
    });
    renderScreen(<OrdersPage />);
    const dialog = await draftDialog();
    await waitFor(() => expect(lineValues(dialog)).toHaveLength(1));
    expect(lineValues(dialog)).toEqual([{ productId: p2.id, unit: 'ml', quantity: '1,000' }]);
    expect(dialog.textContent).toMatch(/1 sản phẩm/);
    expect(alertCalls(calls).filter((c) => !q(c).cursor).length).toBeGreaterThanOrEqual(2);
    expect(writes(calls)).toEqual([]);
  });

  it('keeps all 101 suggestions until the user removes one, then saves only through the explicit builder', async () => {
    nav.reset('/kho/don-dat-hang', prefillUrl(wA.id));
    const many = Array.from({ length: 101 }, (_, i) => product(300 + i));
    const alerts = many.map((p) => lowAlert(p, '0.000', '1.000'));
    const calls = setup({
      me: grants.all,
      products: many,
      alerts: (call) => {
        const page = pages(alerts, call);
        return json(alertPage(page.items, page.nextCursor));
      },
      write: (call) => json({ ...call.body, id: uid(95), code: 'DH-261205-AAAA' }, 201),
    });
    const user = userEvent.setup();
    renderScreen(<OrdersPage />);
    const dialog = await draftDialog();
    await waitFor(() => expect(lineValues(dialog)).toHaveLength(101), { timeout: 20000 });
    await user.selectOptions(
      within(dialog).getByRole('combobox', { name: 'Nhà cung cấp' }),
      supplier.id,
    );
    await user.click(within(dialog).getByRole('button', { name: 'Tạo nháp' }));
    await within(dialog).findByText('Đơn đặt hàng chỉ được có tối đa 100 dòng sản phẩm.');
    expect(lineValues(dialog)).toHaveLength(101);
    expect(writes(calls)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Xóa sản phẩm 101' }));
    await user.click(within(dialog).getByRole('button', { name: 'Tạo nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const body = writes(calls)[0]!.body as { lines: unknown[]; supplierId: string };
    expect(body.supplierId).toBe(supplier.id);
    expect(body.lines).toHaveLength(100);
    expect(body.lines[0]).toEqual({
      productId: many[0]!.id,
      enteredUnit: 'ml',
      enteredQuantity: expect.stringMatching(/^1(\.0{1,3})?$/),
    });
  }, 60000);

  it('requires a supplier before the single explicit POST', async () => {
    nav.reset('/kho/don-dat-hang', prefillUrl(wA.id));
    const calls = setup({
      me: grants.all,
      products: [p1],
      alerts: () => json(alertPage([lowAlert(p1, '17.000', '20.000')])),
      write: (call) => json({ ...call.body, id: uid(95), code: 'DH-261205-AAAA' }, 201),
    });
    const user = userEvent.setup();
    renderScreen(<OrdersPage />);
    const dialog = await draftDialog();
    await waitFor(() => expect(lineValues(dialog)).toHaveLength(1));
    await user.click(within(dialog).getByRole('button', { name: 'Tạo nháp' }));
    const field = within(dialog).getByRole('combobox', { name: 'Nhà cung cấp' });
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(writes(calls)).toEqual([]);
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Đơn vị đặt' }), 'Hộp');
    await user.clear(within(dialog).getByRole('textbox', { name: 'Số lượng đặt' }));
    await user.type(within(dialog).getByRole('textbox', { name: 'Số lượng đặt' }), '0,3');
    await user.selectOptions(field, supplier.id);
    await user.click(within(dialog).getByRole('button', { name: 'Tạo nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      method: 'POST',
      path: '/inventory/purchase-orders',
      body: {
        supplierId: supplier.id,
        warehouseId: wA.id,
        lines: [{ productId: p1.id, enteredUnit: 'Hộp', enteredQuantity: '0.3' }],
      },
    });
  });

  it('keeps an edited draft through refetches and confirms before switching warehouse', async () => {
    nav.reset('/kho/don-dat-hang', prefillUrl(wA.id));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls = setup({
      me: grants.all,
      products: [p1, p2],
      alerts: (call) =>
        json(
          alertPage(
            new URLSearchParams(call.search).get('warehouseId') === wB.id
              ? [lowAlert(p2, '1.000', '4.000', wB.id)]
              : [lowAlert(p1, '17.000', '20.000')],
          ),
        ),
    });
    const user = userEvent.setup();
    renderScreen(<OrdersPage />, client);
    const dialog = await draftDialog();
    await waitFor(() => expect(lineValues(dialog)).toHaveLength(1));
    const quantity = within(dialog).getByRole('textbox', { name: 'Số lượng đặt' });
    await user.clear(quantity);
    await user.type(quantity, '5');
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['inventory'] });
    });
    await flush();
    expect(lineValues(dialog)).toEqual([{ productId: p1.id, unit: 'ml', quantity: '5' }]);
    await act(async () => {
      nav.go(`/kho/don-dat-hang?${prefillUrl(wB.id)}`);
    });
    await flush();
    expect(lineValues(screen.getByRole('dialog'))).toEqual([
      { productId: p1.id, unit: 'ml', quantity: '5' },
    ]);
    await user.click(await screen.findByRole('button', { name: /^Bỏ nội dung/ }));
    await waitFor(() =>
      expect(lineValues(screen.getByRole('dialog'))).toEqual([
        { productId: p2.id, unit: 'ml', quantity: '3,000' },
      ]),
    );
    expect((screen.getByRole('combobox', { name: 'Kho nhận' }) as HTMLSelectElement).value).toBe(
      wB.id,
    );
    expect(writes(calls)).toEqual([]);
  });

  it.each([
    ['an uncovered branch warehouse', grants.branchA, prefillUrl(wB.id)],
    ['the central warehouse for a branch manager', grants.mixed, prefillUrl(wCentral.id)],
    ['an archived warehouse', grants.all, prefillUrl(wArchived.id)],
    ['a malformed warehouse id', grants.all, 'from=low_stock&warehouseId=not-a-uuid'],
    ['an expiry source', grants.all, `from=expiring&warehouseId=${wA.id}`],
    ['a read-only user', grants.viewAll, prefillUrl(wA.id)],
  ] as const)('does not seed a draft for %s', async (_label, me, search) => {
    nav.reset('/kho/don-dat-hang', search);
    const calls = setup({
      me,
      products: [p1],
      alerts: () => json(alertPage([lowAlert(p1, '17.000', '20.000')])),
    });
    renderScreen(<OrdersPage />);
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'GET' && c.path === '/inventory/purchase-orders')).toBe(
        true,
      ),
    );
    await flush();
    const dialog = screen.queryByRole('dialog', { name: 'Tạo nháp đơn đặt hàng' });
    if (dialog) expect(lineValues(dialog).filter((line) => line.productId)).toEqual([]);
    expect(alertCalls(calls)).toEqual([]);
    expect(writes(calls)).toEqual([]);
  });

  it('drops a late suggestion from the previous identity', async () => {
    nav.reset('/kho/don-dat-hang', prefillUrl(wA.id));
    let release!: (response: Response) => void;
    let first = true;
    const calls = setup({
      me: grants.all,
      products: [p1],
      alerts: () => {
        if (!first) return json(alertPage([]));
        first = false;
        return new Promise<Response>((done) => {
          release = done;
        });
      },
    });
    function SwitchIdentity() {
      const session = useAuthSession();
      return <button onClick={() => session.establish('next-identity')}>Đổi phiên</button>;
    }
    renderScreen(
      <>
        <SwitchIdentity />
        <OrdersPage />
      </>,
    );
    await waitFor(() => expect(alertCalls(calls)).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Đổi phiên', hidden: true }));
    await waitFor(() =>
      expect(nav.router.replace).toHaveBeenCalledWith('/kho/don-dat-hang', { scroll: false }),
    );
    await act(async () => {
      release(json(alertPage([lowAlert(p1, '17.000', '20.000')])));
    });
    await flush();
    const dialog = screen.queryByRole('dialog', { name: 'Tạo nháp đơn đặt hàng' });
    if (dialog) expect(lineValues(dialog).filter((line) => line.productId)).toEqual([]);
    expect(writes(calls)).toEqual([]);
  });
});
