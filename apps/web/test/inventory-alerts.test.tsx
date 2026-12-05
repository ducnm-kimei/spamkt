// @vitest-environment jsdom
// Alerts screen /kho/canh-bao (S8-16c AC07), using the real route component.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AlertsPage from '../app/(main)/(app)/kho/canh-bao/page';
import type { components, operations } from '../lib/api/schema';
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
  const state = { pathname: '/kho/canh-bao', search: '' };
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const go = (href: string) => {
    const url = new URL(href, 'http://demo.spa.localhost');
    state.pathname = url.pathname;
    state.search = url.search.replace(/^\?/, '');
    notify();
  };
  return {
    state,
    reset(search = '') {
      state.pathname = '/kho/canh-bao';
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
type PendingPage = operations['listPendingIssues']['responses'][200]['content']['application/json'];
type PendingIssue = PendingPage['items'][number];
type Warehouse = components['schemas']['WarehouseDto'];

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner: Me = {
  ...ownerMe,
  // The harness owner holds only the owner role; restate its key as the Me enum literal.
  memberships: ownerMe.memberships.map((m) => ({
    ...m,
    role: { ...m.role, systemKey: 'owner' as const },
  })),
  permissions: { 'inventory.view': ALL, 'inventory.manage': ALL },
};
const at = '2026-12-01T01:00:00Z';
const warehouse = (n: number, name: string, branchId: string | null): Warehouse => ({
  id: uid(n),
  name,
  branchId,
  isDefault: false,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: at,
  updatedAt: at,
});
const wA = warehouse(20, 'Kho Q1', uid(2));
const wB = warehouse(21, 'Kho Q3', uid(3));
const wCentral = warehouse(22, 'Kho tổng', null);
const low: AlertItem = {
  kind: 'low_stock',
  warehouseId: wA.id,
  productId: uid(40),
  productCode: 'VT01',
  productName: 'Tinh chất',
  baseUnit: 'ml',
  quantity: '17.000',
  minQuantity: '20.000',
};
const unstocked: AlertItem = {
  ...low,
  productId: uid(41),
  productCode: 'VT02',
  productName: 'Bông tẩy trang',
  baseUnit: 'miếng',
  quantity: '0.000',
  minQuantity: '12.500',
};
const expiring: AlertItem = {
  kind: 'expiring',
  warehouseId: wA.id,
  productId: uid(40),
  productCode: 'VT01',
  productName: 'Tinh chất',
  baseUnit: 'ml',
  quantity: '5.000',
  lotCode: 'L01',
  expiryDate: '2026-12-15',
  daysLeft: 10,
};
const expired: AlertItem = {
  ...expiring,
  kind: 'expired',
  warehouseId: wB.id,
  productId: uid(42),
  productCode: 'VT03',
  productName: 'Mặt nạ',
  lotCode: 'L09',
  expiryDate: '2026-11-30',
  daysLeft: -5,
};
const issue: PendingIssue = {
  id: uid(60),
  appointmentId: uid(61),
  branchId: uid(2),
  productId: uid(40),
  productCode: 'VT01',
  productName: 'Tinh chất',
  baseUnit: 'ml',
  warehouseId: wA.id,
  shortageQuantity: '2.000',
  reasonCode: 'insufficient_stock',
  sourceDocumentId: null,
  createdAt: at,
  resolution: null,
};
const counts = { lowStock: 7, expiring: 5, expired: 2, pendingIssues: 4 };
const byKind: Record<string, AlertItem[]> = {
  low_stock: [low],
  expiring: [expiring],
  expired: [expired],
};
const page = (items: AlertItem[], nextCursor: string | null = null, c = counts): AlertPage => ({
  counts: c,
  items,
  nextCursor,
});

type Handlers = {
  me?: Me;
  alerts?: (call: Call) => Response | Promise<Response>;
  pending?: (call: Call) => Response | Promise<Response>;
};
function setup(handlers: Handlers = {}) {
  return mockApi((call) => {
    if (call.path === '/me') return json(handlers.me ?? owner);
    if (call.method !== 'GET') return problem(404, 'NOT_FOUND');
    const query = new URLSearchParams(call.search);
    if (call.path === '/inventory/warehouses')
      return json({
        items: query.get('limit') === '1' ? [wA] : [wA, wB, wCentral],
        nextCursor: null,
      });
    if (call.path === '/inventory/alerts')
      return handlers.alerts?.(call) ?? json(page(byKind[query.get('kind') ?? 'low_stock'] ?? []));
    if (call.path === '/inventory/pending-issues')
      return handlers.pending?.(call) ?? json({ items: [issue], nextCursor: null });
    return problem(404, 'NOT_FOUND');
  });
}
const query = (call: Call) => Object.fromEntries(new URLSearchParams(call.search));
const alertCalls = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === '/inventory/alerts');
const pendingCalls = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === '/inventory/pending-issues');
const alertsRegion = () => screen.getByRole('region', { name: 'Cảnh báo kho' });
const pendingRegion = () => screen.getByRole('region', { name: /^Phiếu cần xử lý/ });
const alertRows = () => within(alertsRegion()).queryAllByRole('listitem');
const pendingRows = () => within(pendingRegion()).queryAllByRole('listitem');
const busy = (button: HTMLElement) =>
  button.getAttribute('aria-disabled') === 'true' || (button as HTMLButtonElement).disabled;
async function renderAlerts(client?: QueryClient) {
  const Page = await loadAlertsPage();
  renderScreen(<Page />, client);
  await screen.findByRole('region', { name: 'Cảnh báo kho' });
}
function captureRequests() {
  const fetch = globalThis.fetch;
  const requests: Request[] = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    return fetch(request);
  });
  return requests;
}

beforeEach(() => {
  polyfillDialog();
  nav.reset();
  nav.router.replace.mockClear();
  nav.router.push.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('inventory alerts screen', () => {
  it('requests each generated alert kind and shows server counts instead of counting rows', async () => {
    const user = userEvent.setup();
    const calls = setup();
    await renderAlerts();
    await within(alertsRegion()).findByText(/VT01/);
    await within(pendingRegion()).findByText(/VT01/);
    expect(query(alertCalls(calls)[0]!)).toMatchObject({ limit: '50' });
    expect(query(alertCalls(calls)[0]!).kind ?? 'low_stock').toBe('low_stock');
    expect(query(pendingCalls(calls)[0]!)).toMatchObject({ limit: '50' });
    expect(query(pendingCalls(calls)[0]!).status ?? 'open').toBe('open');
    expect(screen.getByRole('tab', { name: /^Dưới mức tối thiểu\D*7\D*$/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /^Sắp hết hạn\D*5\D*$/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /^Đã hết hạn\D*2\D*$/ })).toBeTruthy();
    expect(within(pendingRegion()).getByRole('heading', { name: /4/ })).toBeTruthy();
    expect(alertRows()).toHaveLength(1);
    expect(pendingRows()).toHaveLength(1);

    await user.click(screen.getByRole('tab', { name: /^Sắp hết hạn/ }));
    await within(alertsRegion()).findByText(/L01/);
    await user.click(screen.getByRole('tab', { name: /^Đã hết hạn/ }));
    await within(alertsRegion()).findByText(/L09/);
    expect(alertCalls(calls).map((c) => query(c).kind ?? 'low_stock')).toEqual([
      'low_stock',
      'expiring',
      'expired',
    ]);
    for (const call of alertCalls(calls)) expect(query(call).limit).toBe('50');
    expect(screen.getByRole('tab', { name: /^Đã hết hạn/ }).getAttribute('aria-selected')).toBe(
      'true',
    );
    // Counts come from the server only, never from the rows on screen or other endpoints.
    expect(
      calls.filter((c) =>
        /^\/(customers|appointments)|^\/inventory\/(stock|min-levels)/.test(c.path),
      ),
    ).toEqual([]);
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('renders server low-stock aggregates, including unstocked minima, with text labels', async () => {
    setup({ alerts: () => json(page([low, unstocked])) });
    await renderAlerts();
    await within(alertsRegion()).findByText(/VT02/);
    const [first, second] = alertRows();
    expect(first!.textContent).toContain('VT01');
    expect(first!.textContent).toContain('Tinh chất');
    expect(first!.textContent).toContain('Kho Q1');
    expect(first!.textContent).toContain('Dưới mức tối thiểu');
    expect(first!.textContent).toMatch(/Tồn 17\b/);
    expect(first!.textContent).toMatch(/Tối thiểu 20\b/);
    expect(first!.textContent).toContain('ml');
    expect(second!.textContent).toMatch(/Tồn 0\b/);
    expect(second!.textContent).toContain('Tối thiểu 12,5');
    expect(second!.textContent).toContain('miếng');
  });

  it('renders lots with Vietnam dates and day labels, never as low-stock rows', async () => {
    const user = userEvent.setup();
    const calls = setup();
    await renderAlerts();
    await user.click(await screen.findByRole('tab', { name: /^Sắp hết hạn/ }));
    await within(alertsRegion()).findByText(/L01/);
    const soon = alertRows()[0]!;
    expect(soon.textContent).toContain('Sắp hết hạn');
    expect(soon.textContent).toContain('15/12/2026');
    expect(soon.textContent).toContain('Còn 10 ngày');
    expect(soon.textContent).toContain('Kho Q1');
    expect(soon.textContent).not.toContain('Tối thiểu');
    await user.click(screen.getByRole('tab', { name: /^Đã hết hạn/ }));
    await within(alertsRegion()).findByText(/L09/);
    const gone = alertRows()[0]!;
    expect(gone.textContent).toContain('Đã hết hạn');
    expect(gone.textContent).toContain('30/11/2026');
    expect(gone.textContent).toContain('Quá hạn 5 ngày');
    expect(gone.textContent).toContain('Kho Q3');
    expect(gone.textContent).not.toContain('Tối thiểu');
    expect(alertRows()).toHaveLength(1);
    expect(calls.filter((c) => c.path.startsWith('/inventory/stock'))).toEqual([]);
  });

  it.each([
    ['equal stock and minimum', { lowStock: 0, expiring: 0, expired: 0, pendingIssues: 0 }],
    ['zero minimum', { lowStock: 0, expiring: 3, expired: 0, pendingIssues: 0 }],
  ])('shows the server empty state for %s without client reclassification', async (_label, c) => {
    const calls = setup({
      alerts: () => json(page([], null, c)),
      pending: () => json({ items: [], nextCursor: null }),
    });
    await renderAlerts();
    await within(alertsRegion()).findByText('Không có cảnh báo');
    expect(alertRows()).toHaveLength(0);
    expect(screen.getByRole('tab', { name: /^Dưới mức tối thiểu\D*0\D*$/ })).toBeTruthy();
    expect(
      calls.filter((call) => /^\/inventory\/(stock|min-levels|products)/.test(call.path)),
    ).toEqual([]);
  });

  it.each([
    ['kind=bogus', 'bogus'],
    ['kind=LOW_STOCK', 'LOW_STOCK'],
    ['warehouseId=not-a-uuid', 'not-a-uuid'],
    [`warehouseId=${uid(20)}x&kind=expired`, `${uid(20)}x`],
  ])('reports the malformed URL filter %s and never sends it', async (search, bad) => {
    nav.reset(search);
    const calls = setup();
    await renderAlerts();
    await screen.findByText(/Bộ lọc trong đường dẫn không hợp lệ/);
    await act(async () => {
      await Promise.resolve();
    });
    for (const call of [...alertCalls(calls), ...pendingCalls(calls)])
      expect(Object.values(query(call))).not.toContain(bad);
  });

  it('applies a valid deep link to both alert and pending reads', async () => {
    nav.reset(`kind=expired&warehouseId=${wB.id}`);
    const calls = setup();
    await renderAlerts();
    await within(alertsRegion()).findByText(/L09/);
    expect(query(alertCalls(calls)[0]!)).toMatchObject({ kind: 'expired', warehouseId: wB.id });
    await waitFor(() => expect(pendingCalls(calls).length).toBeGreaterThan(0));
    expect(query(pendingCalls(calls).at(-1)!)).toMatchObject({ warehouseId: wB.id });
    expect((screen.getByRole('combobox', { name: 'Kho' }) as HTMLSelectElement).value).toBe(wB.id);
  });

  it.each(['panel=pending', 'kind=pending'])(
    'focuses the pending panel from %s',
    async (search) => {
      nav.reset(search);
      const calls = setup();
      await renderAlerts();
      await within(pendingRegion()).findByText(/VT01/);
      await waitFor(() => expect(alertCalls(calls).length).toBeGreaterThan(0));
      expect(screen.queryByText(/Bộ lọc trong đường dẫn không hợp lệ/)).toBeNull();
      for (const call of alertCalls(calls)) expect(query(call).kind).toBe('low_stock');
      expect(pendingCalls(calls).length).toBeGreaterThan(0);
      await waitFor(() => expect(pendingRegion().contains(document.activeElement)).toBe(true));
    },
  );

  it('pages alerts and pending with independent cursors and drops repeated rows', async () => {
    const user = userEvent.setup();
    const second = { ...issue, id: uid(62), appointmentId: uid(63), productCode: 'VT09' };
    const calls = setup({
      alerts: (call) =>
        new URLSearchParams(call.search).get('cursor') === 'a2'
          ? json(page([low, unstocked]))
          : json(page([low], 'a2')),
      pending: (call) =>
        new URLSearchParams(call.search).get('cursor') === 'p2'
          ? json({ items: [issue, second], nextCursor: null })
          : json({ items: [issue], nextCursor: 'p2' }),
    });
    await renderAlerts();
    await within(alertsRegion()).findByText(/VT01/);
    await user.click(within(alertsRegion()).getByRole('button', { name: 'Xem thêm' }));
    await within(alertsRegion()).findByText(/VT02/);
    expect(alertRows()).toHaveLength(2);
    expect(pendingCalls(calls).every((c) => query(c).cursor === undefined)).toBe(true);
    await user.click(within(pendingRegion()).getByRole('button', { name: 'Xem thêm' }));
    await within(pendingRegion()).findByText(/VT09/);
    expect(pendingRows()).toHaveLength(2);
    expect(alertCalls(calls).map((c) => query(c).cursor)).toEqual([undefined, 'a2']);
    expect(pendingCalls(calls).map((c) => query(c).cursor)).toEqual([undefined, 'p2']);
    expect(within(alertsRegion()).queryByRole('button', { name: 'Xem thêm' })).toBeNull();
    expect(within(pendingRegion()).queryByRole('button', { name: 'Xem thêm' })).toBeNull();
  });

  it('resets both cursors on a warehouse change and aborts the obsolete read', async () => {
    const user = userEvent.setup();
    let release!: (response: Response) => void;
    const calls = setup({
      alerts: (call) => {
        const q = new URLSearchParams(call.search);
        if (q.get('warehouseId') === wB.id)
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        if (q.get('warehouseId') === wA.id) return json(page([unstocked]));
        return json(page([low], 'a2'));
      },
      pending: () => json({ items: [issue], nextCursor: 'p2' }),
    });
    const requests = captureRequests();
    await renderAlerts();
    await within(alertsRegion()).findByText(/VT01/);
    const filter = screen.getByRole('combobox', { name: 'Kho' });
    expect(within(filter).getByRole('option', { name: 'Tất cả kho trong phạm vi' })).toBeTruthy();
    await user.selectOptions(filter, wB.id);
    await waitFor(() =>
      expect(alertCalls(calls).some((c) => query(c).warehouseId === wB.id)).toBe(true),
    );
    const obsoleteRequest = requests.find((request) => {
      const url = new URL(request.url);
      return (
        request.method === 'GET' &&
        url.pathname === '/api/inventory/alerts' &&
        url.searchParams.get('warehouseId') === wB.id &&
        url.searchParams.get('kind') === 'low_stock' &&
        !url.searchParams.has('cursor')
      );
    });
    expect(obsoleteRequest).toBeDefined();
    expect(obsoleteRequest!.signal.aborted).toBe(false);
    await user.selectOptions(filter, wA.id);
    await within(alertsRegion()).findByText(/VT02/);
    expect(obsoleteRequest!.signal.aborted).toBe(true);
    await act(async () => {
      release(json(page([expired])));
    });
    expect(within(alertsRegion()).queryByText(/L09/)).toBeNull();
    for (const call of [...alertCalls(calls), ...pendingCalls(calls)].filter(
      (c) => query(c).warehouseId,
    ))
      expect(query(call).cursor).toBeUndefined();
    expect(query(pendingCalls(calls).at(-1)!).warehouseId).toBe(wA.id);
  });

  it('shows loading, then a retryable error, without losing the selected filter', async () => {
    nav.reset(`warehouseId=${wA.id}`);
    let release!: (response: Response) => void;
    let fail = true;
    const calls = setup({
      alerts: () =>
        fail
          ? new Promise<Response>((resolve) => {
              release = resolve;
            })
          : json(page([low])),
    });
    await renderAlerts();
    await waitFor(() => expect(alertCalls(calls)).toHaveLength(1));
    expect(within(alertsRegion()).getByRole('status')).toBeTruthy();
    expect(alertRows()).toHaveLength(0);
    await act(async () => {
      release(problem(503, 'SERVICE_UNAVAILABLE'));
    });
    const failure = await within(alertsRegion()).findByRole('alert');
    expect(failure.textContent).toContain('Không tải được dữ liệu.');
    fail = false;
    await userEvent.click(within(failure).getByRole('button', { name: 'Thử lại' }));
    await within(alertsRegion()).findByText(/VT01/);
    expect(alertCalls(calls)).toHaveLength(2);
    expect(query(alertCalls(calls)[1]!).warehouseId).toBe(wA.id);
    expect((screen.getByRole('combobox', { name: 'Kho' }) as HTMLSelectElement).value).toBe(wA.id);
  });

  it('keeps loaded rows and the filter when the next page fails, then retries the same cursor', async () => {
    const user = userEvent.setup();
    nav.reset(`warehouseId=${wA.id}`);
    let release!: (response: Response) => void;
    let attempt = 0;
    const calls = setup({
      alerts: (call) => {
        if (!new URLSearchParams(call.search).has('cursor')) return json(page([low], 'a2'));
        attempt += 1;
        if (attempt === 1)
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        return json(page([unstocked]));
      },
    });
    await renderAlerts();
    await within(alertsRegion()).findByText(/VT01/);
    const more = within(alertsRegion()).getByRole('button', { name: 'Xem thêm' });
    await user.click(more);
    await waitFor(() => expect(busy(more)).toBe(true));
    fireEvent.click(more);
    expect(alertCalls(calls).filter((c) => query(c).cursor)).toHaveLength(1);
    await act(async () => {
      release(problem(503, 'SERVICE_UNAVAILABLE'));
    });
    const failure = await within(alertsRegion()).findByRole('alert');
    expect(alertRows()).toHaveLength(1);
    expect((screen.getByRole('combobox', { name: 'Kho' }) as HTMLSelectElement).value).toBe(wA.id);
    await user.click(within(failure).getByRole('button', { name: 'Thử lại' }));
    await within(alertsRegion()).findByText(/VT02/);
    const paged = alertCalls(calls).filter((c) => query(c).cursor);
    expect(paged.map((c) => query(c))).toEqual([
      expect.objectContaining({ cursor: 'a2', warehouseId: wA.id }),
      expect.objectContaining({ cursor: 'a2', warehouseId: wA.id }),
    ]);
    expect(alertRows()).toHaveLength(2);
  });

  it('distinguishes a filtered empty result and clears the filter explicitly', async () => {
    const user = userEvent.setup();
    nav.reset(`warehouseId=${wB.id}`);
    const calls = setup({
      alerts: (call) =>
        new URLSearchParams(call.search).get('warehouseId')
          ? json(page([], null, { lowStock: 0, expiring: 0, expired: 0, pendingIssues: 0 }))
          : json(page([low])),
      pending: () => json({ items: [], nextCursor: null }),
    });
    await renderAlerts();
    await within(alertsRegion()).findByText('Không có kết quả phù hợp.');
    await user.click(within(alertsRegion()).getByRole('button', { name: 'Xóa bộ lọc' }));
    await within(alertsRegion()).findByText(/VT01/);
    expect(query(alertCalls(calls).at(-1)!).warehouseId).toBeUndefined();
    expect((screen.getByRole('combobox', { name: 'Kho' }) as HTMLSelectElement).value).toBe('');
  });

  it.each([403, 404])('hides rows after a %s on refetch', async (status) => {
    let denied = false;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls = setup({
      alerts: () =>
        denied
          ? problem(status, status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND')
          : json(page([low])),
    });
    await renderAlerts(client);
    await within(alertsRegion()).findByText(/VT01/);
    const meCalls = calls.filter((c) => c.path === '/me').length;
    denied = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['inventory'] });
    });
    await waitFor(() => expect(document.body.textContent).not.toMatch(/Tồn 17\b/));
    if (status === 403)
      await waitFor(() =>
        expect(calls.filter((c) => c.path === '/me').length).toBeGreaterThan(meCalls),
      );
  });
});
