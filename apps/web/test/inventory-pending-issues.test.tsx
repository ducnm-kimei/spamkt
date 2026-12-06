// @vitest-environment jsdom
// Pending consumption issues on /kho/canh-bao (S8-16c AC08, AC15), using the real route component.
// UI doubles prove requests and outcomes; the API suite owns the database authority.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AlertsPage from '../app/(main)/(app)/kho/canh-bao/page';
import type { components, operations } from '../lib/api/schema';
import { useAuthSession } from '../lib/auth/auth-provider';
import { ME_QUERY_KEY, type Me } from '../lib/auth/use-me';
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
  const go = (href: string) => {
    const url = new URL(href, 'http://demo.spa.localhost');
    state.pathname = url.pathname;
    state.search = url.search.replace(/^\?/, '');
    for (const listener of listeners) listener();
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
type PendingPage = operations['listPendingIssues']['responses'][200]['content']['application/json'];
type PendingIssue = PendingPage['items'][number];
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
// Custom roles only: visibility follows current grants, never role names or system keys.
const meWith = (permissions: Me['permissions'], n = 70): Me => ({
  ...ownerMe,
  user: { ...ownerMe.user, id: uid(n) },
  isOwner: false,
  memberships: [
    { branch: null, role: { id: uid(n + 1), name: 'Vai trò tùy chỉnh', systemKey: null } },
  ],
  permissions,
});
const grants = {
  all: meWith({ 'inventory.view': scope({ all: true }), 'inventory.manage': scope({ all: true }) }),
  branchA: meWith({
    'inventory.view': scope({ branchIds: [A] }),
    'inventory.manage': scope({ branchIds: [A] }),
  }),
  branchB: meWith({
    'inventory.view': scope({ branchIds: [B] }),
    'inventory.manage': scope({ branchIds: [B] }),
  }),
  viewAll: meWith({ 'inventory.view': scope({ all: true }) }),
  mixed: meWith({
    'inventory.view': scope({ all: true }),
    'inventory.manage': scope({ branchIds: [A] }),
  }),
  revoked: meWith({
    'inventory.view': scope({ branchIds: [A] }),
    'inventory.manage': scope({}),
  }),
  consume: meWith({ 'inventory.consume': scope({ all: true }) }),
  none: meWith({}),
} satisfies Record<string, Me>;

const at = '2026-12-01T01:00:00Z';
const warehouse = (n: number, name: string, branchId: string | null): Warehouse => ({
  id: uid(n),
  name,
  branchId,
  isDefault: true,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: at,
  updatedAt: at,
});
const wA = warehouse(20, 'Kho Q1', A);
const wB = warehouse(21, 'Kho Q3', B);
const wCentral = warehouse(22, 'Kho tổng', null);
const pending = (
  n: number,
  code: string,
  warehouseId: string | null,
  branchId = A,
  extra: Partial<PendingIssue> = {},
): PendingIssue => ({
  id: uid(n),
  appointmentId: uid(n + 1),
  branchId,
  productId: uid(n + 2),
  productCode: code,
  productName: `Vật tư ${code}`,
  baseUnit: 'ống',
  warehouseId,
  shortageQuantity: '2.000',
  reasonCode: warehouseId ? 'insufficient_stock' : 'no_default_warehouse',
  sourceDocumentId: null,
  createdAt: at,
  resolution: null,
  ...extra,
});
const iA = pending(30, 'VT-A', wA.id);
const iB = pending(33, 'VT-B', wB.id, B);
const iCentral = pending(36, 'VT-C', wCentral.id);
const iNull = pending(39, 'VT-N', null);
const iResolved = pending(42, 'VT-R', wA.id, A, {
  resolution: {
    outcome: 'dismissed',
    documentId: null,
    reason: 'Đã xử lý tay',
    actorUserId: uid(1),
    createdAt: at,
  },
});
const resolve = (issue: PendingIssue, outcome: 'retried' | 'dismissed'): PendingIssue => ({
  ...issue,
  resolution: {
    outcome,
    documentId: outcome === 'retried' ? uid(90) : null,
    reason: outcome === 'dismissed' ? 'x' : null,
    actorUserId: uid(70),
    createdAt: at,
  },
});

type Server = {
  me: Me;
  open: PendingIssue[];
  retry?: (call: Call) => Response | Promise<Response>;
  dismiss?: (call: Call) => Response | Promise<Response>;
};
type Raw = { method: string; path: string; search: string; body: string };
function setup(server: Server) {
  const calls = mockApi((call) => {
    if (call.path === '/me') return json(server.me);
    const query = new URLSearchParams(call.search);
    if (call.method === 'GET' && call.path === '/inventory/warehouses')
      return json({
        items: query.get('limit') === '1' ? [wA] : [wA, wB, wCentral],
        nextCursor: null,
      });
    if (call.method === 'GET' && call.path === '/inventory/alerts')
      return json({
        counts: { lowStock: 0, expiring: 0, expired: 0, pendingIssues: server.open.length },
        items: [],
        nextCursor: null,
      } satisfies AlertPage);
    if (call.method === 'GET' && call.path === '/inventory/pending-issues')
      return json({ items: server.open, nextCursor: null } satisfies PendingPage);
    const action = /^\/inventory\/pending-issues\/([^/]+)\/(retry|dismiss)$/.exec(call.path);
    if (call.method === 'POST' && action?.[2] === 'retry')
      return server.retry?.(call) ?? problem(404, 'NOT_FOUND');
    if (call.method === 'POST' && action?.[2] === 'dismiss')
      return server.dismiss?.(call) ?? problem(404, 'NOT_FOUND');
    return problem(404, 'NOT_FOUND');
  });
  // Raw request capture: Call.body cannot tell an absent body from JSON {}.
  const fetch = globalThis.fetch;
  const raw: Raw[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    raw.push({
      method: request.method,
      path: url.pathname.replace('/api', ''),
      search: url.search,
      body: await request.clone().text(),
    });
    return fetch(request);
  });
  return { calls, raw };
}
const writes = (raw: Raw[]) => raw.filter((r) => r.method !== 'GET');
const gets = (calls: Call[], path: string) =>
  calls.filter((c) => c.method === 'GET' && c.path === path);
const forbiddenPaths = (calls: Call[]) =>
  calls.filter(
    (c) =>
      /^\/(customers|appointments|conversations)/.test(c.path) ||
      (c.method !== 'GET' && !c.path.startsWith('/inventory/pending-issues/')),
  );
const pendingRegion = () => screen.getByRole('region', { name: /^Phiếu cần xử lý/ });
const rowOf = (code: string) => {
  const row = within(pendingRegion())
    .queryAllByRole('listitem')
    .find((item) => item.textContent?.includes(code));
  if (!row) throw new Error(`No pending row ${code}`);
  return row;
};
const hasRow = (code: string) =>
  within(pendingRegion())
    .queryAllByRole('listitem')
    .some((item) => item.textContent?.includes(code));
const retryButton = (code: string) =>
  within(rowOf(code)).queryByRole('button', { name: /^Trừ lại/ });
const dismissButton = (code: string) =>
  within(rowOf(code)).queryByRole('button', { name: /^Bỏ qua/ });
const busy = (button: HTMLElement) =>
  button.getAttribute('aria-disabled') === 'true' || (button as HTMLButtonElement).disabled;
const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
async function renderPending(client?: QueryClient) {
  const Page = await loadAlertsPage();
  renderScreen(<Page />, client);
  await screen.findByRole('region', { name: /^Phiếu cần xử lý/ });
}
async function openDismiss(code: string) {
  await userEvent.click(dismissButton(code)!);
  const dialog = await screen.findByRole('dialog', { name: 'Bỏ qua phiếu cần xử lý' });
  return {
    dialog,
    reason: within(dialog).getByRole('textbox', { name: 'Lý do' }) as HTMLTextAreaElement,
    confirm: within(dialog).getByRole('button', { name: 'Xác nhận bỏ qua' }),
  };
}

beforeEach(() => {
  polyfillDialog();
  nav.reset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('pending issue rows', () => {
  it('shows only appointment, product, base shortage, warehouse and reason', async () => {
    const { calls } = setup({ me: grants.all, open: [iA, iNull] });
    await renderPending();
    await waitFor(() => expect(hasRow('VT-N')).toBe(true));
    const row = rowOf('VT-A');
    const text = row.textContent ?? '';
    const labels = [
      text,
      ...within(row)
        .queryAllByRole('link')
        .map((link) => link.getAttribute('href') ?? ''),
    ].join(' ');
    expect(labels).toContain(iA.appointmentId);
    expect(text).toContain('VT-A');
    expect(text).toContain('Vật tư VT-A');
    expect(text).toContain('2 ống');
    expect(text).toContain('Kho Q1');
    expect(text).toContain('Không đủ tồn kho');
    expect(rowOf('VT-N').textContent).toContain('Chưa có kho mặc định');
    expect(forbiddenPaths(calls)).toEqual([]);
  });

  it('disables actions for rows that already carry a resolution', async () => {
    setup({ me: grants.all, open: [iA, iResolved] });
    await renderPending();
    await waitFor(() => expect(hasRow('VT-R')).toBe(true));
    for (const button of [retryButton('VT-R'), dismissButton('VT-R')])
      expect(button === null || busy(button)).toBe(true);
    expect(busy(retryButton('VT-A')!)).toBe(false);
  });

  it.each([
    ['all', grants.all, { 'VT-A': true, 'VT-B': true, 'VT-C': true, 'VT-N': true }],
    ['branchA', grants.branchA, { 'VT-A': true, 'VT-B': false, 'VT-C': false, 'VT-N': false }],
    ['branchB', grants.branchB, { 'VT-A': false, 'VT-B': true, 'VT-C': false, 'VT-N': false }],
    ['viewAll', grants.viewAll, { 'VT-A': false, 'VT-B': false, 'VT-C': false, 'VT-N': false }],
    ['mixed', grants.mixed, { 'VT-A': true, 'VT-B': false, 'VT-C': false, 'VT-N': false }],
    ['revoked', grants.revoked, { 'VT-A': false, 'VT-B': false, 'VT-C': false, 'VT-N': false }],
  ] as const)('derives row actions from current %s grants', async (_label, me, expected) => {
    // The fixture returns every row so the UI rule is proven even if the server scope widened.
    setup({ me, open: [iA, iB, iCentral, iNull] });
    await renderPending();
    await waitFor(() => expect(hasRow('VT-N')).toBe(true));
    for (const [code, allowed] of Object.entries(expected)) {
      expect(retryButton(code) !== null && !busy(retryButton(code)!)).toBe(allowed);
      expect(dismissButton(code) !== null && !busy(dismissButton(code)!)).toBe(allowed);
    }
  });

  it.each([
    ['consume', grants.consume],
    ['none', grants.none],
  ] as const)('never reads pending issues with %s grants', async (_label, me) => {
    const { calls } = setup({ me, open: [iA] });
    const Page = await loadAlertsPage();
    renderScreen(<Page />);
    await waitFor(() => expect(gets(calls, '/me').length).toBeGreaterThan(0));
    await flush();
    expect(screen.queryByRole('region', { name: /^Phiếu cần xử lý/ })).toBeNull();
    expect(gets(calls, '/inventory/pending-issues')).toEqual([]);
  });

  it('reports a disabled inventory package without reading pending issues', async () => {
    const { calls } = setup({ me: grants.all, open: [iA] });
    const base = globalThis.fetch;
    let gateReads = 0;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url);
      if (url.pathname.endsWith('/inventory/warehouses') && url.searchParams.get('limit') === '1') {
        gateReads += 1;
        return Promise.resolve(problem(403, 'INVENTORY_DISABLED'));
      }
      return base(input, init);
    });
    const Page = await loadAlertsPage();
    renderScreen(<Page />);
    await waitFor(() => expect(gateReads).toBeGreaterThan(0));
    await flush();
    await flush();
    expect(screen.queryByRole('region', { name: /^Phiếu cần xử lý/ })).toBeNull();
    expect(gets(calls, '/inventory/pending-issues')).toEqual([]);
  });
});

describe('retrying a pending issue', () => {
  it('sends a bodyless POST, refreshes pending, alerts and stock, and touches no appointment', async () => {
    const server: Server = { me: grants.all, open: [iA, iB] };
    server.retry = () => {
      server.open = [iB];
      return json(resolve(iA, 'retried'));
    };
    const { calls, raw } = setup(server);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stockKey = ['inventory', 'stock', 'balances', {}] as const;
    await renderPending(client);
    await waitFor(() => expect(hasRow('VT-A')).toBe(true));
    client.setQueryData(stockKey, { pages: [], pageParams: [] });
    expect(client.getQueryState(stockKey)).toBeDefined();
    expect(client.getQueryState(stockKey)?.data).toEqual({ pages: [], pageParams: [] });
    expect(client.getQueryState(stockKey)?.isInvalidated).toBe(false);
    expect(screen.getByRole('heading', { name: /^Phiếu cần xử lý\D*2\D*$/ })).toBeTruthy();
    const pendingBefore = gets(calls, '/inventory/pending-issues').length;
    const alertsBefore = gets(calls, '/inventory/alerts').length;
    await userEvent.click(retryButton('VT-A')!);
    await waitFor(() => expect(hasRow('VT-A')).toBe(false));
    expect(writes(raw)).toEqual([
      {
        method: 'POST',
        path: `/inventory/pending-issues/${iA.id}/retry`,
        search: '',
        body: '',
      },
    ]);
    expect(gets(calls, '/inventory/pending-issues').length).toBeGreaterThan(pendingBefore);
    expect(gets(calls, '/inventory/alerts').length).toBeGreaterThan(alertsBefore);
    await screen.findByRole('heading', { name: /^Phiếu cần xử lý\D*1\D*$/ });
    expect(client.getQueryState(stockKey)?.isInvalidated).toBe(true);
    expect(await screen.findByText(/Đã trừ lại/)).toBeTruthy();
    expect(hasRow('VT-B')).toBe(true);
    expect(forbiddenPaths(calls)).toEqual([]);
  });

  it('links a missing default warehouse to settings and sends no guessed warehouse on the next explicit attempt', async () => {
    let configured = false;
    const server: Server = { me: grants.all, open: [iNull] };
    server.retry = () => {
      if (!configured) return problem(409, 'DEFAULT_WAREHOUSE_REQUIRED');
      server.open = [];
      return json(resolve(iNull, 'retried'));
    };
    const { calls, raw } = setup(server);
    await renderPending();
    await waitFor(() => expect(hasRow('VT-N')).toBe(true));
    await userEvent.click(retryButton('VT-N')!);
    await within(pendingRegion()).findByText(
      'Cần cấu hình kho mặc định cho cơ sở trước khi trừ lại.',
    );
    expect(
      within(pendingRegion())
        .getAllByRole('link')
        .some((link) => link.getAttribute('href') === '/kho/cai-dat'),
    ).toBe(true);
    expect(hasRow('VT-N')).toBe(true);
    fireEvent(window, new Event('online'));
    fireEvent(window, new Event('focus'));
    await flush();
    expect(writes(raw)).toHaveLength(1);
    // The owner configures the default elsewhere; the UI never does it and never sends one.
    configured = true;
    await userEvent.click(retryButton('VT-N')!);
    await waitFor(() => expect(hasRow('VT-N')).toBe(false));
    expect(writes(raw)).toEqual([
      { method: 'POST', path: `/inventory/pending-issues/${iNull.id}/retry`, search: '', body: '' },
      { method: 'POST', path: `/inventory/pending-issues/${iNull.id}/retry`, search: '', body: '' },
    ]);
    expect(
      calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/inventory/pending-issues/')),
    ).toEqual([]);
  });

  it('keeps a still-short issue open without replay', async () => {
    const server: Server = {
      me: grants.all,
      open: [iA],
      retry: () => problem(409, 'INSUFFICIENT_STOCK'),
    };
    const { raw } = setup(server);
    await renderPending();
    await waitFor(() => expect(hasRow('VT-A')).toBe(true));
    await userEvent.click(retryButton('VT-A')!);
    await within(pendingRegion()).findByText('Không đủ tồn kho.');
    expect(hasRow('VT-A')).toBe(true);
    await waitFor(() => expect(busy(retryButton('VT-A')!)).toBe(false));
    fireEvent(window, new Event('focus'));
    await flush();
    expect(writes(raw)).toHaveLength(1);
    expect(screen.queryByText(/Đã trừ lại/)).toBeNull();
  });

  it('reports an already resolved issue, refetches, and never replays or toasts success', async () => {
    const server: Server = { me: grants.all, open: [iA, iB] };
    server.retry = () => {
      server.open = [iB];
      return problem(409, 'PENDING_ISSUE_RESOLVED');
    };
    const { calls, raw } = setup(server);
    await renderPending();
    await waitFor(() => expect(hasRow('VT-A')).toBe(true));
    const before = gets(calls, '/inventory/pending-issues').length;
    await userEvent.click(retryButton('VT-A')!);
    await screen.findByText('Mục này đã được xử lý.');
    await waitFor(() =>
      expect(gets(calls, '/inventory/pending-issues').length).toBeGreaterThan(before),
    );
    await waitFor(() => expect(hasRow('VT-A')).toBe(false));
    expect(writes(raw)).toHaveLength(1);
    expect(screen.queryByText(/Đã trừ lại/)).toBeNull();
  });

  it('locks the row while pending so a double click sends one request', async () => {
    let release!: (response: Response) => void;
    const server: Server = {
      me: grants.all,
      open: [iA],
      retry: () =>
        new Promise<Response>((done) => {
          release = done;
        }),
    };
    const { raw } = setup(server);
    await renderPending();
    await waitFor(() => expect(hasRow('VT-A')).toBe(true));
    const button = retryButton('VT-A')!;
    await userEvent.dblClick(button);
    fireEvent.click(button);
    await waitFor(() => expect(writes(raw)).toHaveLength(1));
    expect(busy(retryButton('VT-A')!)).toBe(true);
    expect(busy(dismissButton('VT-A')!)).toBe(true);
    await act(async () => {
      release(problem(409, 'INSUFFICIENT_STOCK'));
    });
    await waitFor(() => expect(busy(retryButton('VT-A')!)).toBe(false));
    expect(writes(raw)).toHaveLength(1);
  });

  it.each(['network', 'server'] as const)(
    'does not replay after a %s failure even when the client retries mutations',
    async (failure) => {
      const server: Server = {
        me: grants.all,
        open: [iA],
        retry: () => {
          if (failure === 'network') throw new TypeError('Failed to fetch');
          return problem(503, 'SERVICE_UNAVAILABLE');
        },
      };
      const { raw } = setup(server);
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: 3, retryDelay: 0 } },
      });
      await renderPending(client);
      await waitFor(() => expect(hasRow('VT-A')).toBe(true));
      await userEvent.click(retryButton('VT-A')!);
      await within(pendingRegion()).findByText('Đã xảy ra lỗi. Vui lòng thử lại.');
      fireEvent(window, new Event('online'));
      fireEvent(window, new Event('focus'));
      await flush();
      expect(writes(raw)).toHaveLength(1);
      expect(hasRow('VT-A')).toBe(true);
    },
  );

  it('refreshes current access after a 403 and shows the not-found text for a 404', async () => {
    for (const status of [403, 404] as const) {
      const server: Server = {
        me: grants.all,
        open: [iA],
        retry: () => problem(status, status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND'),
      };
      const { calls } = setup(server);
      await renderPending();
      await waitFor(() => expect(hasRow('VT-A')).toBe(true));
      const meBefore = gets(calls, '/me').length;
      const gateBefore = calls.filter(
        (c) =>
          c.path === '/inventory/warehouses' && new URLSearchParams(c.search).get('limit') === '1',
      ).length;
      if (status === 403) server.me = grants.viewAll;
      await userEvent.click(retryButton('VT-A')!);
      await within(pendingRegion()).findByText(
        status === 403 ? 'Bạn không có quyền thực hiện thao tác này.' : 'Không tìm thấy dữ liệu.',
      );
      if (status === 403) {
        await waitFor(() => expect(gets(calls, '/me').length).toBeGreaterThan(meBefore));
        await waitFor(() =>
          expect(
            calls.filter(
              (c) =>
                c.path === '/inventory/warehouses' &&
                new URLSearchParams(c.search).get('limit') === '1',
            ).length,
          ).toBeGreaterThan(gateBefore),
        );
        await waitFor(() => expect(retryButton('VT-A')).toBeNull());
      }
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('ignores a late success or 403 from the previous identity', async () => {
    for (const late of ['success', 'forbidden'] as const) {
      let release!: (response: Response) => void;
      const server: Server = {
        me: grants.all,
        open: [iA],
        retry: () =>
          new Promise<Response>((done) => {
            release = done;
          }),
      };
      function SwitchIdentity() {
        const session = useAuthSession();
        return <button onClick={() => session.establish(`next-${late}`)}>Đổi phiên</button>;
      }
      const { calls, raw } = setup(server);
      const Page = await loadAlertsPage();
      renderScreen(
        <>
          <SwitchIdentity />
          <Page />
        </>,
      );
      await waitFor(() => expect(hasRow('VT-A')).toBe(true));
      await userEvent.click(retryButton('VT-A')!);
      await waitFor(() => expect(writes(raw)).toHaveLength(1));
      fireEvent.click(screen.getByRole('button', { name: 'Đổi phiên', hidden: true }));
      await waitFor(() => expect(hasRow('VT-A')).toBe(true));
      await flush();
      const meAfterSwitch = gets(calls, '/me').length;
      await act(async () => {
        release(
          late === 'success' ? json(resolve(iA, 'retried')) : problem(403, 'PERMISSION_DENIED'),
        );
      });
      await flush();
      expect(screen.queryByText(/Đã trừ lại/)).toBeNull();
      expect(screen.queryByText('Bạn không có quyền thực hiện thao tác này.')).toBeNull();
      expect(gets(calls, '/me').length).toBe(meAfterSwitch);
      expect(busy(retryButton('VT-A')!)).toBe(false);
      expect(writes(raw)).toHaveLength(1);
      cleanup();
      vi.unstubAllGlobals();
    }
  });
});

describe('dismissing a pending issue', () => {
  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['501 characters', 'x'.repeat(501)],
    ['501 code points', '🌿'.repeat(501)],
    ['NUL', 'a\u0000b'],
  ])('rejects a %s reason in place without a request', async (_label, value) => {
    const { raw } = setup({
      me: grants.all,
      open: [iA],
      dismiss: () => json(resolve(iA, 'dismissed')),
    });
    await renderPending();
    await waitFor(() => expect(hasRow('VT-A')).toBe(true));
    const { reason, confirm } = await openDismiss('VT-A');
    fireEvent.change(reason, { target: { value } });
    await userEvent.click(confirm);
    expect(reason.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(reason);
    expect(
      document.getElementById(reason.getAttribute('aria-describedby')!)?.textContent,
    ).toBeTruthy();
    expect(reason.value).toBe(value);
    expect(writes(raw)).toEqual([]);
  });

  it.each([
    ['one character', 'x'],
    ['500 characters', 'x'.repeat(500)],
    ['500 code points', '🌿'.repeat(500)],
  ])('sends exactly {reason} for a %s reason and refreshes the panel', async (_label, value) => {
    const server: Server = { me: grants.all, open: [iA, iB] };
    server.dismiss = () => {
      server.open = [iB];
      return json(resolve(iA, 'dismissed'));
    };
    const { calls, raw } = setup(server);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stockKey = ['inventory', 'stock', 'balances', {}] as const;
    await renderPending(client);
    await waitFor(() => expect(hasRow('VT-A')).toBe(true));
    client.setQueryData(stockKey, { pages: [], pageParams: [] });
    expect(client.getQueryState(stockKey)).toBeDefined();
    expect(client.getQueryState(stockKey)?.data).toEqual({ pages: [], pageParams: [] });
    expect(client.getQueryState(stockKey)?.isInvalidated).toBe(false);
    const alertsBefore = gets(calls, '/inventory/alerts').length;
    const { reason, confirm } = await openDismiss('VT-A');
    fireEvent.change(reason, { target: { value } });
    await userEvent.click(confirm);
    await waitFor(() => expect(hasRow('VT-A')).toBe(false));
    expect(writes(raw)).toHaveLength(1);
    expect(writes(raw)[0]).toMatchObject({
      method: 'POST',
      path: `/inventory/pending-issues/${iA.id}/dismiss`,
      search: '',
    });
    expect(JSON.parse(writes(raw)[0]!.body)).toStrictEqual({ reason: value });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(gets(calls, '/inventory/alerts').length).toBeGreaterThan(alertsBefore);
    expect(client.getQueryState(stockKey)?.isInvalidated).toBe(true);
    expect(forbiddenPaths(calls)).toEqual([]);
  });

  it('keeps the reason after a failure, focuses the error, and returns focus on close', async () => {
    const { raw } = setup({
      me: grants.all,
      open: [iA],
      dismiss: () => problem(503, 'SERVICE_UNAVAILABLE'),
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: 3, retryDelay: 0 } },
    });
    await renderPending(client);
    await waitFor(() => expect(hasRow('VT-A')).toBe(true));
    const opener = dismissButton('VT-A')!;
    const { dialog, reason, confirm } = await openDismiss('VT-A');
    await userEvent.type(reason, 'Khách đổi dịch vụ');
    await userEvent.click(confirm);
    const failure = await within(dialog).findByRole('alert');
    expect(failure.textContent).toContain('Đã xảy ra lỗi. Vui lòng thử lại.');
    expect(document.activeElement).toBe(failure);
    expect(reason.value).toBe('Khách đổi dịch vụ');
    await flush();
    expect(writes(raw)).toHaveLength(1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(opener);
  });

  it('reports an already resolved issue and refetches without repeating the dismissal', async () => {
    const server: Server = { me: grants.all, open: [iA] };
    server.dismiss = () => {
      server.open = [];
      return problem(409, 'PENDING_ISSUE_RESOLVED');
    };
    const { raw } = setup(server);
    await renderPending();
    await waitFor(() => expect(hasRow('VT-A')).toBe(true));
    const { reason, confirm } = await openDismiss('VT-A');
    await userEvent.type(reason, 'Đã xử lý');
    await userEvent.click(confirm);
    await screen.findByText('Mục này đã được xử lý.');
    await waitFor(() => expect(hasRow('VT-A')).toBe(false));
    await flush();
    expect(writes(raw)).toHaveLength(1);
  });

  it('blocks submission when current grants are revoked while the dialog is open', async () => {
    const server: Server = {
      me: grants.all,
      open: [iA],
      dismiss: () => json(resolve(iA, 'dismissed')),
    };
    const { raw } = setup(server);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await renderPending(client);
    await waitFor(() => expect(hasRow('VT-A')).toBe(true));
    const { reason } = await openDismiss('VT-A');
    await userEvent.type(reason, 'Lý do cũ');
    server.me = grants.viewAll;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ME_QUERY_KEY });
    });
    await waitFor(() => expect(retryButton('VT-A')).toBeNull());
    const confirm = screen.queryByRole('button', { name: 'Xác nhận bỏ qua' });
    if (confirm) {
      fireEvent.click(confirm);
      await flush();
    }
    expect(writes(raw)).toEqual([]);
  });
});
