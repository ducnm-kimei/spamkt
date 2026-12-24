// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, useState, useSyncExternalStore, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/kho/dinh-muc/page';
import { NormFormDialog } from '../components/inventory/norm-form-dialog';
import { useAuthSession } from '../lib/auth/auth-provider';
import type { AuthSession } from '../lib/auth/session';
import { ME_QUERY_KEY, type Me } from '../lib/auth/use-me';
import {
  normProductsKey,
  serviceNormsKey,
  useCurrentInventoryContext,
  useNormProducts,
  usePutServiceNorms,
  type InventoryService,
  type NormSet,
  type CurrentContextGuard,
  type PutNormSetBody,
  type ServiceNormMutationCallbacks,
} from '../lib/inventory/norms';
import { INVENTORY_AVAILABILITY_QUERY_KEY, INVENTORY_QUERY_KEY } from '../lib/inventory/queries';
import {
  json,
  mockApi,
  ownerMe,
  problem,
  polyfillDialog,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('next/navigation', () => ({ usePathname: () => '/kho/dinh-muc' }));

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const me: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { ...ownerMe.memberships[0]!.role, systemKey: 'owner' } }],
  permissions: { 'inventory.view': ALL },
};
const a = { id: uid(41), name: 'Chăm sóc da cơ bản', status: 'active' };
const b = { id: uid(42), name: 'Liệu trình đã ngừng', status: 'archived' };
const c = { id: uid(43), name: 'Dịch vụ mới', status: 'active' };
const normPath = (id: string) => `/inventory/services/${id}/norms`;
const norms = (serviceId = a.id, productName = 'Serum phục hồi', productStatus = 'active') => ({
  serviceId,
  version: 1,
  lines: [
    {
      productId: uid(51),
      productCode: 'VT-001',
      productName,
      productStatus,
      baseUnit: 'ml',
      quantity: '5.000',
    },
  ],
});
const page = (items = [a, b], nextCursor: string | null = null) => json({ items, nextCursor });
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function api(routes: (call: Call) => Response | Promise<Response> | undefined) {
  return mockApi((call) => {
    if (call.path === '/me') return json(me);
    if (call.path === '/inventory/warehouses') return page([]);
    return routes(call);
  });
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const normUpdate: PutNormSetBody = {
  expectedVersion: 0,
  lines: [
    { productId: uid(51), quantity: '0.125' },
    { productId: uid(52), quantity: '12.340' },
  ],
};
const serum = {
  id: uid(51),
  code: 'VT-001',
  name: 'Serum phục hồi',
  kind: 'consumable',
  status: 'active',
  baseUnit: 'ml',
};
const mask = { ...serum, id: uid(52), code: 'VT-002', name: 'Mặt nạ dưỡng ẩm' };
const emptyProducts = { items: [], nextCursor: null };
const mutationCallbacks = () => ({ onSuccess: vi.fn(), onError: vi.fn(), onSettled: vi.fn() });
const service: InventoryService = { id: a.id, name: a.name, status: 'active' };
const emptyNormSet = (version = 0): NormSet => ({ serviceId: a.id, version, lines: [] });
const oneLineNormSet = (product = serum, version = 0, quantity = '5.000'): NormSet => ({
  serviceId: a.id,
  version,
  lines: [
    {
      productId: product.id,
      productCode: product.code,
      productName: product.name,
      productStatus: product.status as 'active' | 'archived',
      baseUnit: product.baseUnit,
      quantity,
    },
  ],
});
const delayedContexts = [
  ['identity', 'success'],
  ['identity', 'error'],
  ['service', 'success'],
  ['service', 'error'],
] as const;

interface NormHookState {
  session: AuthSession;
  guard: CurrentContextGuard;
  mutation: ReturnType<typeof usePutServiceNorms>;
  products: ReturnType<typeof useNormProducts>;
  setServiceId: (serviceId: string | null) => void;
  setSearch: (search: string) => void;
}

function renderNormHooks({
  search = '',
  callbacks = {},
}: { search?: string; callbacks?: ServiceNormMutationCallbacks } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: 3, retryDelay: 0 },
    },
  });
  let current!: NormHookState;
  function Harness() {
    const session = useAuthSession();
    // Identity changes must rerender the existing observers, preserving the current service ref.
    const generation = useSyncExternalStore(session.subscribe, () => session.identityGeneration());
    const [serviceId, setServiceId] = useState<string | null>(a.id);
    const [productSearch, setSearch] = useState(search);
    const guard = useCurrentInventoryContext(generation, serviceId);
    const mutation = usePutServiceNorms(guard, callbacks);
    const products = useNormProducts(guard, productSearch);
    current = { session, guard, mutation, products, setServiceId, setSearch };
    return null;
  }
  renderScreen(<Harness />, queryClient);
  return {
    queryClient,
    get current() {
      return current;
    },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('inventory recipe reading', () => {
  it('keeps the first service selected in StrictMode after an asynchronous catalog load', async () => {
    const catalog = deferredResponse();
    const calls = api((call) => {
      if (call.path === '/inventory/services') {
        return catalog.promise.then((response) => response.clone());
      }
      if (call.path === normPath(a.id)) return json(norms());
      return undefined;
    });
    renderScreen(
      <StrictMode>
        <Page />
      </StrictMode>,
    );

    await waitFor(() =>
      expect(calls.some((call) => call.path === '/inventory/services')).toBe(true),
    );
    await act(async () => catalog.resolve(page([a])));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: a.name }).getAttribute('aria-pressed')).toBe(
        'true',
      );
      const materials = screen.getByRole('region', { name: 'Vật tư theo định mức' });
      expect(within(materials).getByRole('heading', { name: a.name })).toBeTruthy();
      expect(within(materials).getByText('Serum phục hồi')).toBeTruthy();
      expect(calls.some((call) => call.method === 'GET' && call.path === normPath(a.id))).toBe(
        true,
      );
    });
  });

  it('selects the first service for an inventory reader, labels archived records and exposes no price or editor', async () => {
    const calls = api((call) => {
      if (call.path === '/inventory/services') return page();
      if (call.path === normPath(a.id)) return json(norms(a.id, 'Serum phục hồi', 'archived'));
      return undefined;
    });
    const view = renderScreen(<Page />);

    expect(await screen.findByText('Serum phục hồi')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Định mức dịch vụ' })).toBeTruthy();
    expect(screen.getByRole('button', { name: a.name }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: `${b.name} Đã lưu trữ` })).toBeTruthy();
    const materials = screen.getByRole('list', { name: 'Vật tư theo định mức' });
    expect(within(materials).getByText('Đã lưu trữ')).toBeTruthy();
    expect(materials.textContent).toContain('ml');
    expect(view.container.textContent).not.toMatch(/giá|₫|VND/i);
    expect(screen.queryByRole('button', { name: /Sửa|Lưu|Thêm vật tư/ })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Cài đặt dịch vụ' })).toBeNull();
    expect(calls.every((call) => call.method === 'GET' && call.path !== '/services')).toBe(true);
    expect(calls.find((call) => call.path === '/inventory/services')?.search).toBe('?q=&limit=50');
  });

  it('links booking settings only with booking.settings permission', async () => {
    mockApi((call) => {
      if (call.path === '/me')
        return json({ ...me, permissions: { ...me.permissions, 'booking.settings': ALL } });
      if (call.path === '/inventory/warehouses' || call.path === '/inventory/services')
        return page([]);
      return undefined;
    });
    renderScreen(<Page />);
    expect(
      (await screen.findByRole('link', { name: 'Cài đặt dịch vụ' })).getAttribute('href'),
    ).toBe('/cai-dat/dat-lich');
  });

  it('shows an empty catalog without requesting a recipe', async () => {
    const calls = api((call) => (call.path === '/inventory/services' ? page([]) : undefined));
    renderScreen(<Page />);
    expect(await screen.findByText('Chưa có dịch vụ')).toBeTruthy();
    expect(screen.getByText('Chọn dịch vụ để xem định mức.')).toBeTruthy();
    expect(calls.some((call) => call.path.endsWith('/norms'))).toBe(false);
  });

  it('searches and pages services while preserving an explicit selection across searches and refetches', async () => {
    const queries: URLSearchParams[] = [];
    const calls = api((call) => {
      if (call.path === '/inventory/services') {
        const query = new URLSearchParams(call.search);
        queries.push(query);
        if (query.get('q')) return page([]);
        return query.get('cursor') ? page([b]) : page([a], a.id);
      }
      if (call.path === normPath(a.id)) return json(norms());
      if (call.path === normPath(b.id)) return json(norms(b.id, 'Mặt nạ dưỡng ẩm'));
      return undefined;
    });
    const queryClient = client();
    renderScreen(<Page />, queryClient);
    await screen.findByText('Serum phục hồi');
    fireEvent.click(screen.getByRole('button', { name: 'Xem thêm' }));
    const select = await screen.findByRole('button', { name: `${b.name} Đã lưu trữ` });
    select.focus();
    expect(document.activeElement).toBe(select);
    fireEvent.click(select);
    await screen.findByText('Mặt nạ dưỡng ẩm');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm dịch vụ' }), {
      target: { value: ' không khớp ' },
    });
    await screen.findByText('Không có dịch vụ phù hợp.');
    expect(screen.getByText('Mặt nạ dưỡng ẩm')).toBeTruthy();
    expect(screen.getByRole('heading', { name: b.name })).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm dịch vụ' }), {
      target: { value: '' },
    });
    await screen.findByRole('button', { name: a.name });
    await act(() => queryClient.invalidateQueries({ queryKey: INVENTORY_QUERY_KEY }));
    expect(screen.getByText('Mặt nạ dưỡng ẩm')).toBeTruthy();
    expect(queries.some((query) => query.get('cursor') === a.id)).toBe(true);
    expect(queries.some((query) => query.get('q') === 'không khớp')).toBe(true);
    expect(calls.filter((call) => call.path.endsWith('/norms')).at(-1)?.path).toBe(normPath(b.id));
  });

  it.each([
    ['active', 'archived'],
    ['archived', 'active'],
  ] as const)(
    'issue 1497 updates the selected service name and badge on matching refetch (%s to %s)',
    async (initialStatus, freshStatus) => {
      let selectedService = { ...b, status: initialStatus };
      const calls = api((call) => {
        if (call.path === '/inventory/services') {
          const query = new URLSearchParams(call.search);
          return query.get('q') ? page([c]) : page([a, selectedService]);
        }
        if (call.path === normPath(a.id)) return json(norms());
        if (call.path === normPath(b.id)) return json(norms(b.id, 'Mặt nạ dưỡng ẩm'));
        return undefined;
      });
      const queryClient = client();
      renderScreen(<Page />, queryClient);
      await screen.findByText('Serum phục hồi');
      fireEvent.click(
        screen.getByRole('button', {
          name: initialStatus === 'archived' ? `${b.name} Đã lưu trữ` : b.name,
        }),
      );
      await screen.findByText('Mặt nạ dưỡng ẩm');
      const materials = screen.getByRole('region', { name: 'Vật tư theo định mức' });
      expect(within(materials).getByRole('heading', { name: b.name })).toBeTruthy();
      expect(Boolean(within(materials).queryByText('Đã lưu trữ'))).toBe(
        initialStatus === 'archived',
      );

      fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm dịch vụ' }), {
        target: { value: 'không khớp' },
      });
      await screen.findByRole('button', { name: c.name });
      expect(screen.queryByRole('button', { name: new RegExp(b.name) })).toBeNull();
      expect(within(materials).getByRole('heading', { name: b.name })).toBeTruthy();
      expect(within(materials).getByText('Mặt nạ dưỡng ẩm')).toBeTruthy();
      fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm dịch vụ' }), {
        target: { value: '' },
      });
      await screen.findByRole('button', { name: a.name });

      selectedService = { ...selectedService, name: 'Liệu trình đổi tên', status: freshStatus };
      await act(() =>
        queryClient.invalidateQueries({
          queryKey: [...INVENTORY_QUERY_KEY, 1, 'services'],
        }),
      );
      const selectedButton = await screen.findByRole('button', {
        name:
          freshStatus === 'archived' ? `${selectedService.name} Đã lưu trữ` : selectedService.name,
      });
      expect(selectedButton.getAttribute('aria-pressed')).toBe('true');
      expect(
        await within(materials).findByRole('heading', { name: selectedService.name }),
      ).toBeTruthy();
      expect(within(materials).queryByRole('heading', { name: b.name })).toBeNull();
      expect(Boolean(within(materials).queryByText('Đã lưu trữ'))).toBe(freshStatus === 'archived');
      expect(within(materials).getByText('Mặt nạ dưỡng ẩm')).toBeTruthy();
      expect(calls.filter((call) => call.path.endsWith('/norms')).at(-1)?.path).toBe(
        normPath(b.id),
      );
      expect(calls.every((call) => call.method === 'GET')).toBe(true);
    },
  );

  it('shows a recipe empty state', async () => {
    api((call) => {
      if (call.path === '/inventory/services') return page([a]);
      if (call.path === normPath(a.id)) return json({ serviceId: a.id, version: 0, lines: [] });
      return undefined;
    });
    renderScreen(<Page />);
    expect(await screen.findByText('Chưa có định mức cho dịch vụ này.')).toBeTruthy();
  });

  it.each(['selector', 'recipe'] as const)(
    'shows loading and supports retry after a transient %s failure',
    async (failure) => {
      const ready = deferredResponse();
      let failed = false;
      api((call) => {
        if (call.path === '/inventory/services') {
          if (failure === 'selector' && !failed) {
            failed = true;
            return ready.promise;
          }
          return page([a]);
        }
        if (call.path === normPath(a.id)) {
          if (failure === 'recipe' && !failed) {
            failed = true;
            return ready.promise;
          }
          return json(norms());
        }
        return undefined;
      });
      renderScreen(<Page />);
      expect(await screen.findByRole('status', { name: 'Đang tải…' })).toBeTruthy();
      await act(async () => ready.resolve(problem(500, 'INTERNAL_ERROR')));
      expect(await screen.findByRole('alert')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
      expect(await screen.findByText('Serum phục hồi')).toBeTruthy();
    },
  );

  it('ignores service A arriving after service B even if fetch ignores the abort signal', async () => {
    const old = deferredResponse();
    const calls = api((call) => {
      if (call.path === '/inventory/services') return page();
      if (call.path === normPath(a.id)) return old.promise;
      if (call.path === normPath(b.id)) return json(norms(b.id, 'Vật tư dịch vụ B'));
      return undefined;
    });
    renderScreen(<Page />);
    await waitFor(() => expect(calls.some((call) => call.path === normPath(a.id))).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: `${b.name} Đã lưu trữ` }));
    await screen.findByText('Vật tư dịch vụ B');
    await act(async () => old.resolve(json(norms(a.id, 'Vật tư dịch vụ A cũ'))));
    expect(screen.getByText('Vật tư dịch vụ B')).toBeTruthy();
    expect(screen.queryByText('Vật tư dịch vụ A cũ')).toBeNull();
  });

  it('clears old content and resets selection when an authenticated identity is replaced', async () => {
    const old = deferredResponse();
    let replaced = false;
    let reads = 0;
    let session!: AuthSession;
    function Capture() {
      session = useAuthSession();
      return null;
    }
    const calls = api((call) => {
      if (call.path === '/inventory/services') return page(replaced ? [c] : [a, b]);
      if (call.path === normPath(a.id)) {
        reads += 1;
        return reads === 1 ? json(norms(a.id, 'Vật tư người trước')) : old.promise;
      }
      if (call.path === normPath(c.id)) return json(norms(c.id, 'Vật tư người mới'));
      return undefined;
    });
    const queryClient = client();
    renderScreen(
      <>
        <Capture />
        <Page />
      </>,
      queryClient,
    );
    await screen.findByText('Vật tư người trước');
    act(() => {
      void queryClient.invalidateQueries({ queryKey: [...INVENTORY_QUERY_KEY, 1, 'norms', a.id] });
    });
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.getByText('Vật tư người trước')).toBeTruthy();
    replaced = true;
    act(() => session.establish('replacement-test-identity'));
    expect(screen.queryByText('Vật tư người trước')).toBeNull();
    expect(screen.queryByRole('heading', { name: a.name })).toBeNull();
    await screen.findByText('Vật tư người mới');
    await act(async () => old.resolve(json(norms(a.id, 'Vật tư cũ đến trễ'))));
    expect(screen.queryByText('Vật tư cũ đến trễ')).toBeNull();
    expect(screen.getByRole('button', { name: c.name }).getAttribute('aria-pressed')).toBe('true');
    expect(calls.filter((call) => call.path === '/inventory/services')).toHaveLength(2);
  });

  it.each(['INVENTORY_DISABLED', 'PERMISSION_DENIED'] as const)(
    'gates %s before loading the selector',
    async (code) => {
      const calls = mockApi((call) => {
        if (call.path === '/me') return json(me);
        if (call.path === '/inventory/warehouses') return problem(403, code);
        return undefined;
      });
      renderScreen(<Page />);
      if (code === 'INVENTORY_DISABLED')
        await screen.findByText(/Gói hiện tại chưa có tính năng Sản phẩm & kho/);
      else await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' });
      expect(calls.some((call) => call.path === '/inventory/services')).toBe(false);
    },
  );

  it('blocks a user without inventory permissions without requesting inventory data', async () => {
    const calls = mockApi((call) =>
      call.path === '/me' ? json({ ...me, permissions: {} }) : undefined,
    );
    renderScreen(<Page />);
    await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' });
    expect(calls.some((call) => call.path.startsWith('/inventory/'))).toBe(false);
  });

  it.each([403, 404])('clears a previously rendered recipe on terminal %s', async (status) => {
    let revoked = false;
    const calls = mockApi((call) => {
      if (call.path === '/me') return json(me);
      if (call.path === '/inventory/warehouses')
        return revoked && status === 403 ? problem(403, 'PERMISSION_DENIED') : page([]);
      if (call.path === '/inventory/services') return page([a]);
      if (call.path === normPath(a.id))
        return revoked
          ? problem(status, status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND')
          : json(norms());
      return undefined;
    });
    const queryClient = client();
    renderScreen(<Page />, queryClient);
    await screen.findByText('Serum phục hồi');
    revoked = true;
    await act(() =>
      queryClient.invalidateQueries({ queryKey: [...INVENTORY_QUERY_KEY, 1, 'norms', a.id] }),
    );
    if (status === 403) {
      await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' });
      expect(calls.filter((call) => call.path === '/me').length).toBeGreaterThan(1);
      expect(calls.filter((call) => call.path === '/inventory/warehouses').length).toBeGreaterThan(
        1,
      );
    } else expect(await screen.findByText('Không tìm thấy dữ liệu.')).toBeTruthy();
    expect(screen.queryByText('Serum phục hồi')).toBeNull();
  });
});

describe('guarded recipe page editing', () => {
  // A custom role can manage recipes; the reader fixture above remains read-only despite its label.
  const managingMe: Me = {
    ...me,
    isOwner: false,
    memberships: [
      { branch: null, role: { ...me.memberships[0]!.role, systemKey: null, name: 'Quản lý kho' } },
    ],
    permissions: { 'inventory.manage': ALL },
  };

  function editorApi(
    routes: (call: Call) => Response | Promise<Response> | undefined = () => undefined,
  ) {
    return mockApi((call) => {
      const scripted = routes(call);
      if (scripted !== undefined) return scripted;
      if (call.path === '/me') return json(managingMe);
      if (call.path === '/inventory/warehouses') return page([]);
      if (call.path === '/inventory/services') return page();
      if (call.path === '/inventory/products') return json(emptyProducts);
      if (call.method === 'GET' && call.path === normPath(a.id))
        return json(oneLineNormSet(serum, 1));
      if (call.method === 'GET' && call.path === normPath(b.id))
        return json(norms(b.id, 'Vật tư dịch vụ B'));
      if (call.method === 'GET' && call.path === normPath(c.id))
        return json(norms(c.id, 'Vật tư người mới'));
      return undefined;
    });
  }

  function renderRecipePage(queryClient = client()) {
    let session!: AuthSession;
    function Capture() {
      session = useAuthSession();
      return null;
    }
    renderScreen(
      <>
        <Capture />
        <Page />
      </>,
      queryClient,
    );
    return {
      queryClient,
      get session() {
        return session;
      },
    };
  }

  async function openEditor() {
    const edit = await screen.findByRole('button', { name: 'Sửa định mức' });
    expect(edit.classList.contains('min-h-11')).toBe(true);
    fireEvent.click(edit);
    return screen.findByRole('dialog', { name: 'Sửa định mức dịch vụ' });
  }

  beforeEach(() => polyfillDialog());

  it('opens and saves for fresh manage-all using the actual form and exact whole-set PUT body', async () => {
    let snapshot = oneLineNormSet(serum, 1);
    const calls = editorApi((call) => {
      if (call.path === normPath(a.id)) {
        if (call.method === 'PUT') snapshot = oneLineNormSet(serum, 2, '12.340');
        return json(snapshot);
      }
      return undefined;
    });
    renderRecipePage();
    const dialog = await openEditor();
    expect(calls.filter((call) => call.path === '/me')).toHaveLength(2);
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Số lượng vật tư 1' }), {
      target: { value: '12,34' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu định mức' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.filter((call) => call.method === 'PUT')).toEqual([
      {
        method: 'PUT',
        path: normPath(a.id),
        search: '',
        body: { expectedVersion: 1, lines: [{ productId: serum.id, quantity: '12.340' }] },
      },
    ]);
    expect(calls.filter((call) => call.path === '/me')).toHaveLength(3);
    expect(screen.getByRole('list', { name: 'Vật tư theo định mức' }).textContent).toContain(
      '12,34',
    );
    expect(screen.getByText('Đã lưu định mức dịch vụ.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Cài đặt dịch vụ' })).toBeNull();
  });

  it('opens the loaded first service editor in StrictMode after a fresh Me check', async () => {
    const calls = editorApi();
    renderScreen(
      <StrictMode>
        <Page />
      </StrictMode>,
    );

    expect(await screen.findByText('Serum phục hồi')).toBeTruthy();
    expect(screen.getByRole('button', { name: a.name }).getAttribute('aria-pressed')).toBe('true');
    const edit = await screen.findByRole('button', { name: 'Sửa định mức' });
    expect(edit.classList.contains('min-h-11')).toBe(true);
    fireEvent.click(edit);

    const dialog = await screen.findByRole('dialog', { name: 'Sửa định mức dịch vụ' });
    expect(
      within(dialog).getByRole('combobox', { name: 'Vật tư dòng 1: Serum phục hồi' }),
    ).toBeTruthy();
    expect(
      (within(dialog).getByRole('textbox', { name: 'Số lượng vật tư 1' }) as HTMLInputElement)
        .value,
    ).toBe('5,000');
    expect(calls.filter((call) => call.path === '/me').length).toBeGreaterThan(1);
    expect(calls.some((call) => call.method === 'PUT')).toBe(false);
  });

  it.each([
    ['inventory.view with an owner label', me],
    [
      'branch-only manage',
      {
        ...managingMe,
        permissions: {
          'inventory.manage': { ...ALL, all: false, branchIds: [uid(2)] },
        },
      },
    ],
  ] as const)('keeps %s read-only', async (_label, identity) => {
    const calls = editorApi((call) => (call.path === '/me' ? json(identity) : undefined));
    renderRecipePage();
    await screen.findByText('Serum phục hồi');
    expect(screen.queryByRole('button', { name: 'Sửa định mức' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls.some((call) => call.method === 'PUT')).toBe(false);
  });

  it.each(['consume-only', 'no grant', 'no package'] as const)(
    'keeps %s behind InventoryGate',
    async (access) => {
      const calls = editorApi((call) => {
        if (call.path === '/me')
          return json(
            access === 'no package'
              ? managingMe
              : {
                  ...managingMe,
                  permissions: access === 'consume-only' ? { 'inventory.consume': ALL } : {},
                },
          );
        if (access === 'no package' && call.path === '/inventory/warehouses')
          return problem(403, 'INVENTORY_DISABLED');
        return undefined;
      });
      renderRecipePage();
      if (access === 'no package')
        await screen.findByText(/Gói hiện tại chưa có tính năng Sản phẩm & kho/);
      else await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' });
      expect(screen.queryByRole('button', { name: 'Sửa định mức' })).toBeNull();
      expect(calls.some((call) => call.path === '/inventory/services')).toBe(false);
      if (access !== 'no package')
        expect(calls.some((call) => call.path.startsWith('/inventory/'))).toBe(false);
    },
  );

  it('requires successfully loaded norms matching the selected service, including an empty set', async () => {
    const pending = deferredResponse();
    let response: () => Response | Promise<Response> = () => pending.promise;
    editorApi((call) => (call.path === normPath(a.id) ? response() : undefined));
    const view = renderRecipePage();
    await screen.findByRole('button', { name: a.name });
    expect(screen.queryByRole('button', { name: 'Sửa định mức' })).toBeNull();
    await act(async () => pending.resolve(problem(500, 'INTERNAL_ERROR')));
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: 'Sửa định mức' })).toBeNull();
    response = () => json(norms(b.id));
    await act(() =>
      view.queryClient.invalidateQueries({ queryKey: [...INVENTORY_QUERY_KEY, 1, 'norms'] }),
    );
    expect(screen.queryByRole('button', { name: 'Sửa định mức' })).toBeNull();
    response = () => json(emptyNormSet());
    await act(() =>
      view.queryClient.invalidateQueries({ queryKey: [...INVENTORY_QUERY_KEY, 1, 'norms'] }),
    );
    expect(await screen.findByText('Chưa có định mức cho dịch vụ này.')).toBeTruthy();
    expect(await openEditor()).toBeTruthy();
  });

  it.each(['open', 'submit'] as const)(
    'rejects a fresh Me revocation at %s without PUT or cached authorization',
    async (stage) => {
      let identity = managingMe;
      const calls = editorApi((call) => (call.path === '/me' ? json(identity) : undefined));
      const view = renderRecipePage();
      await screen.findByText('Serum phục hồi');
      if (stage === 'submit') await openEditor();
      identity = me;
      fireEvent.click(
        screen.getByRole('button', {
          name: stage === 'open' ? 'Sửa định mức' : 'Lưu định mức',
        }),
      );
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Sửa định mức' })).toBeNull(),
      );
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(view.queryClient.getQueryData(ME_QUERY_KEY)).toEqual(me);
      expect(calls.filter((call) => call.path === '/me')).toHaveLength(stage === 'open' ? 2 : 3);
      expect(calls.some((call) => call.method === 'PUT')).toBe(false);
    },
  );

  it.each(['open', 'submit'] as const)(
    'keeps a failed Me request at %s actionable and never falls back to cached manage-all',
    async (stage) => {
      let fail = false;
      const calls = editorApi((call) => {
        if (call.path === '/me' && fail) return problem(500, 'INTERNAL_ERROR');
        if (call.method === 'PUT') return json(oneLineNormSet(serum, 2));
        return undefined;
      });
      renderRecipePage();
      await screen.findByText('Serum phục hồi');
      if (stage === 'submit') await openEditor();
      fail = true;
      fireEvent.click(
        screen.getByRole('button', {
          name: stage === 'open' ? 'Sửa định mức' : 'Lưu định mức',
        }),
      );
      await screen.findByRole('alert');
      expect(calls.some((call) => call.method === 'PUT')).toBe(false);
      expect(Boolean(screen.queryByRole('dialog'))).toBe(stage === 'submit');
      fail = false;
      if (stage === 'open') {
        fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
        await screen.findByRole('dialog');
      }
      fireEvent.click(screen.getByRole('button', { name: 'Lưu định mức' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(calls.filter((call) => call.method === 'PUT').map((call) => call.body)).toEqual([
        { expectedVersion: 1, lines: [{ productId: serum.id, quantity: '5.000' }] },
      ]);
    },
  );

  it('unmounts an editor immediately when the current Me refetch loses manage-all', async () => {
    let identity = managingMe;
    const calls = editorApi((call) => (call.path === '/me' ? json(identity) : undefined));
    const view = renderRecipePage();
    await openEditor();
    identity = me;
    await act(() => view.queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Sửa định mức' })).toBeNull();
    expect(calls.some((call) => call.method === 'PUT')).toBe(false);
  });

  it.each([
    ['save', 403],
    ['save', 404],
    ['load', 403],
    ['load', 404],
  ] as const)(
    'clears an inaccessible editor on current %s %s before Me catches up',
    async (stage, status) => {
      let inaccessible = false;
      const calls = editorApi((call) => {
        if (call.path === normPath(a.id) && (call.method === 'PUT' || inaccessible))
          return problem(status, status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND');
        return undefined;
      });
      const view = renderRecipePage();
      await openEditor();
      await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
      const invalidate = vi.spyOn(view.queryClient, 'invalidateQueries');
      if (stage === 'save') fireEvent.click(screen.getByRole('button', { name: 'Lưu định mức' }));
      else {
        inaccessible = true;
        await act(() =>
          view.queryClient.invalidateQueries({ queryKey: [...INVENTORY_QUERY_KEY, 1, 'norms'] }),
        );
      }
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.queryByRole('button', { name: 'Sửa định mức' })).toBeNull();
      expect(screen.queryByText('Serum phục hồi')).toBeNull();
      expect(await screen.findByRole('alert')).toBeTruthy();
      if (status === 403) {
        await waitFor(() =>
          expect(
            calls.filter((call) => call.path === '/inventory/warehouses').length,
          ).toBeGreaterThan(1),
        );
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ME_QUERY_KEY });
        expect(invalidate).toHaveBeenCalledWith({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
      } else {
        expect(invalidate.mock.calls.some(([filters]) => filters?.queryKey === ME_QUERY_KEY)).toBe(
          false,
        );
        expect(
          invalidate.mock.calls.some(
            ([filters]) => filters?.queryKey === INVENTORY_AVAILABILITY_QUERY_KEY,
          ),
        ).toBe(false);
      }
      expect(view.queryClient.getQueryData(ME_QUERY_KEY)).toEqual(managingMe);
    },
  );

  it.each(delayedContexts)(
    'silences an A-open response after %s replacement / %s, including rapid open clicks',
    async (replacement, outcome) => {
      const pending = deferredResponse();
      let meReads = 0;
      let replaced = false;
      const calls = editorApi((call) => {
        if (call.path === '/me') return ++meReads === 2 ? pending.promise : json(managingMe);
        if (call.path === '/inventory/services' && replaced) return page([c]);
        return undefined;
      });
      const view = renderRecipePage();
      const edit = await screen.findByRole('button', { name: 'Sửa định mức' });
      fireEvent.click(edit);
      fireEvent.click(edit);
      await waitFor(() => expect(meReads).toBe(2));
      expect(screen.queryByRole('dialog')).toBeNull();
      if (replacement === 'identity') {
        replaced = true;
        act(() => view.session.establish('replacement-open-identity'));
        await screen.findByText('Vật tư người mới');
      } else {
        fireEvent.click(screen.getByRole('button', { name: `${b.name} Đã lưu trữ` }));
        await screen.findByText('Vật tư dịch vụ B');
      }
      const currentDialog = await openEditor();
      await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
      const currentMe = view.queryClient.getQueryData(ME_QUERY_KEY);
      const write = vi.spyOn(view.queryClient, 'setQueryData');
      const invalidate = vi.spyOn(view.queryClient, 'invalidateQueries');
      await act(async () => {
        pending.resolve(outcome === 'success' ? json(me) : problem(403, 'PERMISSION_DENIED'));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(screen.getByRole('dialog')).toBe(currentDialog);
      expect(
        screen.getByRole('heading', { name: replacement === 'identity' ? c.name : b.name }),
      ).toBeTruthy();
      expect(view.queryClient.getQueryData(ME_QUERY_KEY)).toBe(currentMe);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(write).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
      expect(calls.some((call) => call.method === 'PUT')).toBe(false);
    },
  );

  it.each(['success', 'error'] as const)(
    'silences a late save %s after identity replacement without disturbing a new draft',
    async (outcome) => {
      const pending = deferredResponse();
      let replaced = false;
      const calls = editorApi((call) => {
        if (call.method === 'PUT') return pending.promise;
        if (call.path === '/inventory/services' && replaced) return page([c]);
        return undefined;
      });
      const view = renderRecipePage();
      await openEditor();
      fireEvent.click(screen.getByRole('button', { name: 'Lưu định mức' }));
      await waitFor(() => expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1));
      replaced = true;
      act(() => view.session.establish('replacement-saving-identity'));
      expect(screen.queryByRole('dialog')).toBeNull();
      await screen.findByText('Vật tư người mới');
      const currentDialog = await openEditor();
      const quantity = within(currentDialog).getByRole('textbox', {
        name: 'Số lượng vật tư 1',
      }) as HTMLInputElement;
      fireEvent.change(quantity, { target: { value: '8,5' } });
      await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
      const currentKey = serviceNormsKey({ identityGeneration: 2, serviceId: c.id });
      const snapshot = view.queryClient.getQueryData(currentKey);
      const write = vi.spyOn(view.queryClient, 'setQueryData');
      const invalidate = vi.spyOn(view.queryClient, 'invalidateQueries');
      await act(async () => {
        pending.resolve(
          outcome === 'success'
            ? json(oneLineNormSet(serum, 2))
            : problem(403, 'PERMISSION_DENIED'),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(screen.getByRole('dialog')).toBe(currentDialog);
      expect(quantity.value).toBe('8,5');
      expect(screen.getByRole('heading', { name: c.name })).toBeTruthy();
      expect(screen.queryByText('Đã lưu định mức dịch vụ.')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(view.queryClient.getQueryData(currentKey)).toBe(snapshot);
      expect(
        view.queryClient.getQueryData(serviceNormsKey({ identityGeneration: 1, serviceId: a.id })),
      ).toBeUndefined();
      expect(write).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
      expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
    },
  );

  it('retains the mounted draft and original version across metadata/norm refetch and search exclusion', async () => {
    let renamed = false;
    const calls = editorApi((call) => {
      if (call.path === '/inventory/services') {
        if (new URLSearchParams(call.search).get('q')) return page([c]);
        return page([renamed ? { ...a, name: 'Dịch vụ đổi tên', status: 'archived' } : a, b]);
      }
      if (renamed && call.method === 'GET' && call.path === normPath(a.id))
        return json(oneLineNormSet(mask, 19));
      if (call.method === 'PUT') return json(oneLineNormSet(serum, 2, '3.750'));
      return undefined;
    });
    const view = renderRecipePage();
    const dialog = await openEditor();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Số lượng vật tư 1' }), {
      target: { value: '3,75' },
    });
    renamed = true;
    await act(() => view.queryClient.invalidateQueries({ queryKey: [...INVENTORY_QUERY_KEY, 1] }));
    expect(
      await within(dialog).findByText('Vật tư cần dùng cho mỗi lần thực hiện Dịch vụ đổi tên.'),
    ).toBeTruthy();
    expect(within(dialog).getByText('Đã lưu trữ')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm dịch vụ' }), {
      target: { value: 'không khớp' },
    });
    await screen.findByRole('button', { name: c.name });
    expect(screen.queryByRole('button', { name: /Dịch vụ đổi tên/ })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Dịch vụ đổi tên' })).toBeTruthy();
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(
      (within(dialog).getByRole('textbox', { name: 'Số lượng vật tư 1' }) as HTMLInputElement)
        .value,
    ).toBe('3,75');
    expect(
      within(dialog).getByRole('combobox', { name: 'Vật tư dòng 1: Serum phục hồi' }),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu định mức' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.filter((call) => call.method === 'PUT').map((call) => call.body)).toEqual([
      { expectedVersion: 1, lines: [{ productId: serum.id, quantity: '3.750' }] },
    ]);
  });

  it('keeps selection and draft on dirty switch cancellation, forgets that choice, and switches only after discard consent', async () => {
    const calls = editorApi();
    renderRecipePage();
    const dialog = await openEditor();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Số lượng vật tư 1' }), {
      target: { value: '6' },
    });
    const selectB = screen.getByRole('button', { name: `${b.name} Đã lưu trữ` });
    fireEvent.click(selectB);
    const keep = await within(dialog).findByRole('button', { name: 'Tiếp tục chỉnh sửa' });
    const discard = within(dialog).getByRole('button', { name: 'Bỏ thay đổi' });
    expect(keep.compareDocumentPosition(discard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.activeElement).toBe(keep);
    expect(screen.getByRole('button', { name: a.name }).getAttribute('aria-pressed')).toBe('true');
    expect(selectB.getAttribute('aria-pressed')).toBe('false');
    expect(calls.some((call) => call.path === normPath(b.id))).toBe(false);
    fireEvent.click(keep);
    expect(
      (within(dialog).getByRole('textbox', { name: 'Số lượng vật tư 1' }) as HTMLInputElement)
        .value,
    ).toBe('6');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bỏ thay đổi' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: a.name }).getAttribute('aria-pressed')).toBe('true');
    const reopened = await openEditor();
    expect(
      (within(reopened).getByRole('textbox', { name: 'Số lượng vật tư 1' }) as HTMLInputElement)
        .value,
    ).toBe('5,000');
    fireEvent.change(within(reopened).getByRole('textbox', { name: 'Số lượng vật tư 1' }), {
      target: { value: '7' },
    });
    fireEvent.click(selectB);
    fireEvent.click(await within(reopened).findByRole('button', { name: 'Bỏ thay đổi' }));
    await screen.findByText('Vật tư dịch vụ B');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(selectB.getAttribute('aria-pressed')).toBe('true');
    expect(calls.some((call) => call.method === 'PUT')).toBe(false);
    const nextDialog = await openEditor();
    expect(
      within(nextDialog).getByText(`Vật tư cần dùng cho mỗi lần thực hiện ${b.name}.`),
    ).toBeTruthy();
  });

  it('blocks service switching and Esc throughout a pending save', async () => {
    const pending = deferredResponse();
    const calls = editorApi((call) => (call.method === 'PUT' ? pending.promise : undefined));
    renderRecipePage();
    const dialog = await openEditor();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Số lượng vật tư 1' }), {
      target: { value: '6' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu định mức' }));
    await waitFor(() => expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: `${b.name} Đã lưu trữ` }));
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(screen.queryByRole('button', { name: 'Bỏ thay đổi' })).toBeNull();
    expect(screen.getByRole('button', { name: a.name }).getAttribute('aria-pressed')).toBe('true');
    expect(calls.some((call) => call.path === normPath(b.id))).toBe(false);
    await act(async () => pending.resolve(json(oneLineNormSet(serum, 2, '6.000'))));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('button', { name: a.name }).getAttribute('aria-pressed')).toBe('true');
    expect(calls.filter((call) => call.method === 'PUT').map((call) => call.body)).toEqual([
      { expectedVersion: 1, lines: [{ productId: serum.id, quantity: '6.000' }] },
    ]);
  });
});

describe('inventory norm mutation hooks', () => {
  it('uses the generated PUT path and decimal body, then caches and reports a current success', async () => {
    const pending = deferredResponse();
    const saved = {
      ...norms(),
      lines: [serum, mask].map((product, index) => ({
        ...norms().lines[0]!,
        productId: product.id,
        productCode: product.code,
        productName: product.name,
        quantity: normUpdate.lines[index]!.quantity,
      })),
    };
    const callbacks = mutationCallbacks();
    const calls = api((call) => {
      if (call.path === '/inventory/products') return json(emptyProducts);
      if (call.method === 'PUT' && call.path === normPath(a.id)) return pending.promise;
      return undefined;
    });
    const hook = renderNormHooks({ callbacks });
    await waitFor(() => expect(hook.current.products.isSuccess).toBe(true));
    const key = serviceNormsKey(hook.current.guard.context);
    const otherKey = serviceNormsKey({ ...hook.current.guard.context, serviceId: b.id });
    const initial = { serviceId: a.id, version: 0, lines: [] };
    const other = norms(b.id, 'Vật tư dịch vụ B');
    hook.queryClient.setQueryData(key, initial);
    hook.queryClient.setQueryData(otherKey, other);
    let completion!: Promise<unknown>;
    act(() => {
      completion = hook.current.mutation.mutateAsync(normUpdate);
    });
    await waitFor(() => expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1));
    expect(calls.find((call) => call.method === 'PUT')).toEqual({
      method: 'PUT',
      path: normPath(a.id),
      search: '',
      body: normUpdate,
    });
    expect(hook.queryClient.getQueryData(key)).toEqual(initial);
    expect(callbacks.onSuccess).not.toHaveBeenCalled();
    expect(callbacks.onSettled).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve(json(saved));
      await completion;
    });
    await waitFor(() => expect(hook.current.mutation.isSuccess).toBe(true));
    expect(hook.queryClient.getQueryData(key)).toEqual(saved);
    expect(hook.queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    expect(hook.queryClient.getQueryData(otherKey)).toEqual(other);
    expect(hook.queryClient.getQueryState(otherKey)?.isInvalidated).toBe(false);
    expect(callbacks.onSuccess).toHaveBeenCalledTimes(1);
    expect(callbacks.onSuccess).toHaveBeenCalledWith(saved);
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onSettled).toHaveBeenCalledTimes(1);
    expect(callbacks.onSettled).toHaveBeenCalledWith(saved, null);
  });

  it('does not retry a failed PUT even when the real client defaults to three mutation retries', async () => {
    const callbacks = mutationCallbacks();
    const calls = api((call) => {
      if (call.path === '/inventory/products') return json(emptyProducts);
      if (call.method === 'PUT' && call.path === normPath(a.id))
        return problem(500, 'INTERNAL_ERROR');
      return undefined;
    });
    const hook = renderNormHooks({ callbacks });
    await waitFor(() => expect(hook.current.products.isSuccess).toBe(true));
    expect(hook.queryClient.getDefaultOptions().mutations?.retry).toBe(3);
    const key = serviceNormsKey(hook.current.guard.context);
    const snapshot = norms();
    hook.queryClient.setQueryData(key, snapshot);
    const invalidate = vi.spyOn(hook.queryClient, 'invalidateQueries');
    let failure: unknown;
    await act(async () => {
      failure = await hook.current.mutation
        .mutateAsync(normUpdate)
        .catch((error: unknown) => error);
    });
    await waitFor(() => expect(hook.current.mutation.isError).toBe(true));
    expect(hook.current.mutation.failureCount).toBe(1);
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
    expect(hook.current.mutation.error).toBe(failure);
    expect(hook.queryClient.getQueryData(key)).toEqual(snapshot);
    expect(hook.queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    expect(invalidate).not.toHaveBeenCalled();
    expect(callbacks.onSuccess).not.toHaveBeenCalled();
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).toHaveBeenCalledWith(failure);
    expect(callbacks.onSettled).toHaveBeenCalledTimes(1);
    expect(callbacks.onSettled).toHaveBeenCalledWith(undefined, failure);
  });

  it.each(delayedContexts)(
    'suppresses every callback and cache effect for a delayed PUT %s replacement / %s',
    async (replacement, outcome) => {
      const pending = deferredResponse();
      const callbacks = mutationCallbacks();
      const calls = api((call) => {
        if (call.path === '/inventory/products') return json(emptyProducts);
        if (call.method === 'PUT' && call.path === normPath(a.id)) return pending.promise;
        return undefined;
      });
      const hook = renderNormHooks({ callbacks });
      await waitFor(() => expect(hook.current.products.isSuccess).toBe(true));
      const oldGuard = hook.current.guard;
      const oldKey = serviceNormsKey(oldGuard.context);
      const oldSnapshot = norms(a.id, 'Vật tư A đã lưu');
      hook.queryClient.setQueryData(oldKey, oldSnapshot);
      let completion!: Promise<unknown>;
      act(() => {
        completion = hook.current.mutation.mutateAsync(normUpdate).catch((error: unknown) => error);
      });
      await waitFor(() => expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1));
      const mountedSetter = hook.current.setServiceId;
      act(() => {
        if (replacement === 'identity') hook.current.session.establish('replacement-norm-identity');
        else hook.current.setServiceId(b.id);
      });
      await waitFor(() => expect(hook.current.products.isSuccess).toBe(true));
      expect(hook.current.setServiceId).toBe(mountedSetter);
      expect(oldGuard.isCurrent()).toBe(false);
      expect(hook.current.guard.isCurrent()).toBe(true);
      expect(hook.current.guard.context).toEqual({
        identityGeneration:
          oldGuard.context.identityGeneration + (replacement === 'identity' ? 1 : 0),
        serviceId: replacement === 'identity' ? a.id : b.id,
      });
      const currentKey = serviceNormsKey(hook.current.guard.context);
      const currentSnapshot = norms(hook.current.guard.context.serviceId!, 'Vật tư hiện tại');
      hook.queryClient.setQueryData(currentKey, currentSnapshot);
      const productsKey = normProductsKey(hook.current.guard.context, '');
      const productsSnapshot = hook.queryClient.getQueryData(productsKey);
      const write = vi.spyOn(hook.queryClient, 'setQueryData');
      const invalidate = vi.spyOn(hook.queryClient, 'invalidateQueries');

      await act(async () => {
        pending.resolve(
          outcome === 'success'
            ? json(norms(a.id, 'Vật tư A đến trễ'))
            : problem(403, 'PERMISSION_DENIED'),
        );
        await completion;
      });
      expect(hook.queryClient.getQueryData(currentKey)).toEqual(currentSnapshot);
      expect(hook.queryClient.getQueryState(currentKey)?.isInvalidated).toBe(false);
      expect(hook.queryClient.getQueryData(productsKey)).toEqual(productsSnapshot);
      expect(hook.queryClient.getQueryState(productsKey)?.isInvalidated).toBe(false);
      expect(hook.queryClient.getQueryData(oldKey)).toEqual(
        replacement === 'identity' ? undefined : oldSnapshot,
      );
      expect(write).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
      expect(callbacks.onSuccess).not.toHaveBeenCalled();
      expect(callbacks.onError).not.toHaveBeenCalled();
      expect(callbacks.onSettled).not.toHaveBeenCalled();
      expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
    },
  );
});

describe('inventory norm product hooks', () => {
  it('gets active consumables with limit 50 and trimmed search, then requests the second cursor page', async () => {
    const cursor = 'products/page-2+cursor=';
    const first = { items: [serum], nextCursor: cursor };
    const second = { items: [mask], nextCursor: null };
    const calls = api((call) => {
      if (call.path === '/inventory/products')
        return json(new URLSearchParams(call.search).has('cursor') ? second : first);
      return undefined;
    });
    const hook = renderNormHooks({ search: '  dưỡng ẩm  ' });
    await waitFor(() => expect(hook.current.products.isSuccess).toBe(true));
    expect(hook.current.products.hasNextPage).toBe(true);
    await act(async () => {
      await hook.current.products.fetchNextPage();
    });
    await waitFor(() => expect(hook.current.products.hasNextPage).toBe(false));
    const requests = calls.filter((call) => call.path === '/inventory/products');
    expect(
      requests.map((call) => [call.method, Object.fromEntries(new URLSearchParams(call.search))]),
    ).toEqual([
      ['GET', { limit: '50', kind: 'consumable', status: 'active', q: 'dưỡng ẩm' }],
      ['GET', { limit: '50', kind: 'consumable', status: 'active', q: 'dưỡng ẩm', cursor }],
    ]);
    expect(requests.every((call) => Object.keys(call.body).length === 0)).toBe(true);
    const expected = { pages: [first, second], pageParams: [undefined, cursor] };
    expect(hook.current.products.data).toEqual(expected);
    expect(
      hook.queryClient.getQueryData(normProductsKey(hook.current.guard.context, 'dưỡng ẩm')),
    ).toEqual(expected);
  });

  it('omits a blank search and reuses the same cache for equivalent whitespace', async () => {
    const calls = api((call) =>
      call.path === '/inventory/products' ? json(emptyProducts) : undefined,
    );
    const hook = renderNormHooks();
    await waitFor(() => expect(hook.current.products.isSuccess).toBe(true));
    const snapshot = hook.current.products.data;
    act(() => hook.current.setSearch('   '));
    expect(hook.current.products.data).toBe(snapshot);
    const requests = calls.filter((call) => call.path === '/inventory/products');
    expect(requests).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(requests[0]!.search))).toEqual({
      limit: '50',
      kind: 'consumable',
      status: 'active',
    });
  });

  it.each(['search', 'service', 'identity'] as const)(
    'isolates the product cache after a %s change in the mounted hook',
    async (replacement) => {
      let changed = false;
      const first = { items: [serum], nextCursor: null };
      const second = { items: [mask], nextCursor: null };
      const calls = api((call) =>
        call.path === '/inventory/products' ? json(changed ? second : first) : undefined,
      );
      const hook = renderNormHooks({ search: '  serum  ' });
      await waitFor(() => expect(hook.current.products.data?.pages).toEqual([first]));
      const oldContext = hook.current.guard.context;
      const oldKey = normProductsKey(oldContext, 'serum');
      expect(oldKey).toEqual([
        ...INVENTORY_QUERY_KEY,
        oldContext.identityGeneration,
        'norm-products',
        a.id,
        'serum',
      ]);
      const mountedSetter = hook.current.setServiceId;
      act(() => {
        changed = true;
        if (replacement === 'search') hook.current.setSearch('  mặt nạ  ');
        else if (replacement === 'service') hook.current.setServiceId(b.id);
        else hook.current.session.establish('replacement-product-identity');
      });
      await waitFor(() => expect(hook.current.products.data?.pages).toEqual([second]));
      expect(hook.current.setServiceId).toBe(mountedSetter);
      const currentContext = hook.current.guard.context;
      const search = replacement === 'search' ? 'mặt nạ' : 'serum';
      const currentKey = normProductsKey(currentContext, search);
      expect(currentKey).toEqual([
        ...INVENTORY_QUERY_KEY,
        oldContext.identityGeneration + (replacement === 'identity' ? 1 : 0),
        'norm-products',
        replacement === 'service' ? b.id : a.id,
        search,
      ]);
      expect(currentKey).not.toEqual(oldKey);
      expect(hook.queryClient.getQueryData(currentKey)).toEqual({
        pages: [second],
        pageParams: [undefined],
      });
      expect(hook.queryClient.getQueryData(oldKey)).toEqual(
        replacement === 'identity' ? undefined : { pages: [first], pageParams: [undefined] },
      );
      const requests = calls.filter((call) => call.path === '/inventory/products');
      expect(requests).toHaveLength(2);
      expect(new URLSearchParams(requests[1]!.search).get('q')).toBe(search);
    },
  );

  it.each(delayedContexts)(
    'aborts the old product GET and ignores a delayed %s replacement / %s even if fetch completes',
    async (replacement, outcome) => {
      const pending = deferredResponse();
      const fresh = { items: [mask], nextCursor: null };
      let changed = false;
      const calls = api((call) => {
        if (call.path === '/inventory/products') return changed ? json(fresh) : pending.promise;
        return undefined;
      });
      const signals: AbortSignal[] = [];
      const scriptedFetch = globalThis.fetch;
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname === '/api/inventory/products')
          signals.push(request.signal);
        return scriptedFetch(input, init);
      });
      const hook = renderNormHooks({ search: 'serum' });
      await waitFor(() =>
        expect(calls.filter((call) => call.path === '/inventory/products')).toHaveLength(1),
      );
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);
      const oldGuard = hook.current.guard;
      const oldKey = normProductsKey(oldGuard.context, 'serum');
      const mountedSetter = hook.current.setServiceId;
      act(() => {
        changed = true;
        if (replacement === 'identity')
          hook.current.session.establish('replacement-pending-product');
        else hook.current.setServiceId(b.id);
      });
      await waitFor(() => expect(hook.current.products.data?.pages).toEqual([fresh]));
      expect(hook.current.setServiceId).toBe(mountedSetter);
      expect(oldGuard.isCurrent()).toBe(false);
      expect(signals).toHaveLength(2);
      expect(signals[0]!.aborted).toBe(true);
      expect(signals[1]!.aborted).toBe(false);
      const currentKey = normProductsKey(hook.current.guard.context, 'serum');
      const snapshot = hook.queryClient.getQueryData(currentKey);
      const normsKey = serviceNormsKey(hook.current.guard.context);
      const currentNorms = norms(hook.current.guard.context.serviceId!, 'Định mức hiện tại');
      hook.queryClient.setQueryData(normsKey, currentNorms);
      const invalidate = vi.spyOn(hook.queryClient, 'invalidateQueries');

      await act(async () => {
        pending.resolve(
          outcome === 'success'
            ? json({ items: [serum], nextCursor: null })
            : problem(403, 'PERMISSION_DENIED'),
        );
        await pending.promise;
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(hook.current.products.data?.pages).toEqual([fresh]);
      expect(hook.current.products.isSuccess).toBe(true);
      expect(hook.queryClient.getQueryData(currentKey)).toEqual(snapshot);
      expect(hook.queryClient.getQueryState(currentKey)?.isInvalidated).toBe(false);
      expect(hook.queryClient.getQueryData(normsKey)).toEqual(currentNorms);
      expect(hook.queryClient.getQueryState(normsKey)?.isInvalidated).toBe(false);
      expect(hook.queryClient.getQueryData(oldKey)).toBeUndefined();
      expect(invalidate).not.toHaveBeenCalled();
      expect(calls.filter((call) => call.path === '/inventory/products')).toHaveLength(2);
    },
  );
});

describe('standalone inventory norm editor', () => {
  type DialogHarnessProps = {
    initialNorms?: NormSet;
    onOpenChange?: (open: boolean) => void;
    onSaved?: (saved: NormSet) => void;
    onAccessError?: (error: unknown) => void;
    authorizeWrite?: () => Promise<boolean>;
    serviceMetadata?: InventoryService;
  };

  function DialogHarness({
    initialNorms = emptyNormSet(),
    onOpenChange = vi.fn(),
    onSaved = vi.fn(),
    onAccessError = vi.fn(),
    authorizeWrite = vi.fn(async () => true),
    serviceMetadata = service,
  }: DialogHarnessProps) {
    const session = useAuthSession();
    const generation = useSyncExternalStore(session.subscribe, () => session.identityGeneration());
    const guard = useCurrentInventoryContext(generation, serviceMetadata.id);
    return (
      <NormFormDialog
        open
        service={serviceMetadata}
        initialNorms={initialNorms}
        guard={guard}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
        onAccessError={onAccessError}
        authorizeWrite={authorizeWrite}
      />
    );
  }

  const renderEditor = (ui: ReactNode, queryClient = client()) => renderScreen(ui, queryClient);

  function renderDialog(initialProps: DialogHarnessProps = {}, queryClient = client()) {
    let setDialogProps!: (props: DialogHarnessProps) => void;
    function StatefulDialogHarness() {
      const [props, setProps] = useState(initialProps);
      setDialogProps = setProps;
      return <DialogHarness {...props} />;
    }

    const view = renderEditor(<StatefulDialogHarness />, queryClient);
    return {
      ...view,
      update: (props: DialogHarnessProps) => act(() => setDialogProps(props)),
    };
  }

  beforeEach(() => polyfillDialog());

  it('saves the complete version-zero set and normalizes comma quantities without float arithmetic', async () => {
    const existingMask = { ...mask };
    const initial = {
      ...oneLineNormSet(serum, 0, '5.000'),
      lines: [
        ...oneLineNormSet(serum, 0, '5.000').lines,
        {
          productId: existingMask.id,
          productCode: existingMask.code,
          productName: existingMask.name,
          productStatus: 'active' as const,
          baseUnit: existingMask.baseUnit,
          quantity: '1.250',
        },
      ],
    };
    const saved = { ...initial, version: 1 };
    const calls = api((call) => {
      if (call.path === '/inventory/products') return json(emptyProducts);
      if (call.path === normPath(a.id) && call.method === 'GET') return json(initial);
      if (call.path === normPath(a.id) && call.method === 'PUT') return json(saved);
      return undefined;
    });
    const onSaved = vi.fn();
    renderEditor(<DialogHarness initialNorms={initial} onSaved={onSaved} />);

    fireEvent.change(await screen.findByRole('textbox', { name: 'Số lượng vật tư 1' }), {
      target: { value: '12,34' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu định mức' }));

    await waitFor(() => expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1));
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      expectedVersion: 0,
      lines: [
        { productId: serum.id, quantity: '12.340' },
        { productId: mask.id, quantity: '1.250' },
      ],
    });
    expect(onSaved).toHaveBeenCalledWith(saved);
  });

  it('adds and removes rows, searches products, and selects a product from page two', async () => {
    const cursor = 'products/page-2';
    const calls = api((call) => {
      if (call.path === '/inventory/products') {
        const query = new URLSearchParams(call.search);
        return json(
          query.has('cursor')
            ? { items: [mask], nextCursor: null }
            : {
                items: [serum],
                nextCursor: cursor,
              },
        );
      }
      if (call.path === normPath(a.id)) return json(oneLineNormSet());
      return undefined;
    });
    renderEditor(<DialogHarness initialNorms={oneLineNormSet()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Thêm vật tư' }));
    const row2 = screen.getByRole('combobox', { name: 'Chọn vật tư cho dòng 2' });
    await waitFor(() => expect(document.activeElement).toBe(row2));
    expect(row2.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.change(row2, { target: { value: 'mặt nạ' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Xem thêm vật tư' }));
    fireEvent.click(await screen.findByRole('option', { name: /Mặt nạ dưỡng ẩm/ }));

    expect(screen.getByRole('combobox', { name: 'Vật tư dòng 2: Mặt nạ dưỡng ẩm' })).toBeTruthy();
    const selectedRow2 = screen.getByRole('combobox', {
      name: 'Vật tư dòng 2: Mặt nạ dưỡng ẩm',
    });
    fireEvent.click(selectedRow2);
    fireEvent.change(selectedRow2, { target: { value: 'không có kết quả' } });
    expect(screen.getByRole('combobox', { name: 'Vật tư dòng 2: Mặt nạ dưỡng ẩm' })).toBeTruthy();
    fireEvent.click(screen.getByRole('combobox', { name: 'Vật tư dòng 2: Mặt nạ dưỡng ẩm' }));
    fireEvent.click(screen.getByRole('button', { name: 'Xóa dòng vật tư 1' }));
    expect(screen.getByRole('combobox', { name: 'Vật tư dòng 1: Mặt nạ dưỡng ẩm' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Xóa dòng vật tư 2' })).toBeNull();
    expect(calls.some((call) => new URLSearchParams(call.search).get('cursor') === cursor)).toBe(
      true,
    );
  });

  it('keeps archived historical rows visible until explicit removal', async () => {
    const archived = { ...serum, status: 'archived' as const };
    const calls = api((call) =>
      call.path === '/inventory/products'
        ? json(emptyProducts)
        : call.path === normPath(a.id)
          ? json(oneLineNormSet(archived))
          : undefined,
    );
    renderEditor(<DialogHarness initialNorms={oneLineNormSet(archived)} />);

    expect(
      await screen.findByText('Vật tư đã lưu trữ; hãy thay thế hoặc xóa dòng này.'),
    ).toBeTruthy();
    const combo = screen.getByRole('combobox', { name: 'Vật tư dòng 1: Serum phục hồi' });
    expect((combo as HTMLInputElement).value).toBe('Serum phục hồi · ml');
    fireEvent.focus(combo);
    expect(await screen.findByRole('listbox')).toBeTruthy();
    fireEvent.change(combo, { target: { value: 'khác' } });
    fireEvent.keyDown(combo, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByText('Vật tư đã lưu trữ; hãy thay thế hoặc xóa dòng này.')).toBeTruthy();
    expect((combo as HTMLInputElement).value).toBe('Serum phục hồi · ml');
    fireEvent.click(screen.getByRole('button', { name: 'Xóa dòng vật tư 1' }));
    expect(screen.queryByRole('combobox', { name: 'Vật tư dòng 1: Serum phục hồi' })).toBeNull();
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0);
  });

  it('closes the row combobox with Escape while keeping the selected product', async () => {
    api((call) => {
      if (call.path === '/inventory/products')
        return json({ items: [serum, mask], nextCursor: null });
      if (call.path === normPath(a.id)) return json(oneLineNormSet());
      return undefined;
    });
    renderEditor(<DialogHarness initialNorms={oneLineNormSet()} />);
    const combo = await screen.findByRole('combobox', { name: 'Vật tư dòng 1: Serum phục hồi' });
    fireEvent.focus(combo);
    expect(await screen.findByRole('listbox', { name: 'Sản phẩm tiêu hao' })).toBeTruthy();
    expect(await screen.findByRole('option', { name: /Mặt nạ dưỡng ẩm/ })).toBeTruthy();
    fireEvent.keyDown(combo, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect((combo as HTMLInputElement).value).toBe('Serum phục hồi · ml');
    expect(screen.getByRole('combobox', { name: 'Vật tư dòng 1: Serum phục hồi' })).toBeTruthy();
  });

  it('focuses and opens the product picker of each newly added line only', async () => {
    api((call) => {
      if (call.path === '/inventory/products')
        return json({ items: [serum, mask], nextCursor: null });
      if (call.path === normPath(a.id)) return json(oneLineNormSet());
      return undefined;
    });
    renderEditor(<DialogHarness initialNorms={oneLineNormSet()} />);
    const combo = await screen.findByRole('combobox', { name: 'Vật tư dòng 1: Serum phục hồi' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).not.toBe(combo);

    fireEvent.click(screen.getByRole('button', { name: 'Thêm vật tư' }));
    const row2 = screen.getByRole('combobox', { name: 'Chọn vật tư cho dòng 2' });
    await waitFor(() => expect(document.activeElement).toBe(row2));
    expect(screen.getAllByRole('listbox')).toHaveLength(1);
    expect(row2.getAttribute('aria-expanded')).toBe('true');

    fireEvent.keyDown(row2, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(row2.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'Thêm vật tư' }));
    const row3 = screen.getByRole('combobox', { name: 'Chọn vật tư cho dòng 3' });
    await waitFor(() => expect(document.activeElement).toBe(row3));
    expect(screen.getAllByRole('listbox')).toHaveLength(1);
    expect(row3.getAttribute('aria-expanded')).toBe('true');

    fireEvent.keyDown(row3, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Xóa dòng vật tư 3' }));
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('requires an explicit confirmation before saving an empty whole-set clear', async () => {
    const calls = api((call) => {
      if (call.path === '/inventory/products') return json(emptyProducts);
      if (call.path === normPath(a.id) && call.method === 'GET') return json(emptyNormSet());
      if (call.path === normPath(a.id) && call.method === 'PUT') return json(emptyNormSet(1));
      return undefined;
    });
    renderEditor(<DialogHarness />);

    fireEvent.click(await screen.findByRole('button', { name: 'Lưu định mức' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Xác nhận xóa toàn bộ định mức',
    );
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận xóa toàn bộ' }));
    await waitFor(() => expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1));
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      expectedVersion: 0,
      lines: [],
    });
  });

  it('focuses an invalid quantity and never sends a PUT', async () => {
    const calls = api((call) =>
      call.path === '/inventory/products'
        ? json(emptyProducts)
        : call.path === normPath(a.id)
          ? json(oneLineNormSet())
          : undefined,
    );
    renderEditor(<DialogHarness initialNorms={oneLineNormSet()} />);
    const quantity = await screen.findByRole('textbox', { name: 'Số lượng vật tư 1' });
    fireEvent.change(quantity, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu định mức' }));

    expect((await screen.findByRole('alert')).textContent).toContain('Số lượng phải lớn hơn 0');
    expect(document.activeElement).toBe(quantity);
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0);
  });

  it('locks rapid duplicate submissions to one PUT', async () => {
    const pending = deferredResponse();
    const calls = api((call) => {
      if (call.path === '/inventory/products') return json(emptyProducts);
      if (call.path === normPath(a.id) && call.method === 'GET') return json(oneLineNormSet());
      if (call.path === normPath(a.id) && call.method === 'PUT') return pending.promise;
      return undefined;
    });
    renderEditor(<DialogHarness initialNorms={oneLineNormSet()} />);
    const save = await screen.findByRole('button', { name: 'Lưu định mức' });
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1));
    await act(async () => pending.resolve(json(oneLineNormSet(serum, 1))));
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
  });

  it('rechecks write authorization before PUT and closes through the parent when it is denied', async () => {
    const calls = api((call) =>
      call.path === '/inventory/products'
        ? json(emptyProducts)
        : call.path === normPath(a.id)
          ? json(oneLineNormSet())
          : undefined,
    );
    const onOpenChange = vi.fn();
    const authorizeWrite = vi.fn(async () => false);
    renderEditor(
      <DialogHarness
        initialNorms={oneLineNormSet()}
        onOpenChange={onOpenChange}
        authorizeWrite={authorizeWrite}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Lưu định mức' }));

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(authorizeWrite).toHaveBeenCalledTimes(1);
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0);
  });

  it('routes a current 403 through access handling without a generic form error', async () => {
    const calls = api((call) => {
      if (call.path === '/inventory/products') return json(emptyProducts);
      if (call.path === normPath(a.id) && call.method === 'GET') return json(oneLineNormSet());
      if (call.path === normPath(a.id) && call.method === 'PUT')
        return problem(403, 'PERMISSION_DENIED');
      return undefined;
    });
    const onOpenChange = vi.fn();
    const onAccessError = vi.fn();
    renderEditor(
      <DialogHarness
        initialNorms={oneLineNormSet()}
        onOpenChange={onOpenChange}
        onAccessError={onAccessError}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Lưu định mức' }));

    await waitFor(() => expect(onAccessError).toHaveBeenCalledTimes(1));
    expect(onAccessError.mock.calls[0]?.[0]).toMatchObject({ status: 403 });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
  });

  it('puts keep-editing first in the dirty close confirmation', async () => {
    api((call) =>
      call.path === '/inventory/products'
        ? json(emptyProducts)
        : call.path === normPath(a.id)
          ? json(oneLineNormSet())
          : undefined,
    );
    const onOpenChange = vi.fn();
    renderEditor(<DialogHarness initialNorms={oneLineNormSet()} onOpenChange={onOpenChange} />);
    fireEvent.change(await screen.findByRole('textbox', { name: 'Số lượng vật tư 1' }), {
      target: { value: '6.000' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));

    const keepEditing = await screen.findByRole('button', { name: 'Tiếp tục chỉnh sửa' });
    const discard = screen.getByRole('button', { name: 'Bỏ thay đổi' });
    expect(
      keepEditing.compareDocumentPosition(discard) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(document.activeElement).toBe(keepEditing);
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.click(keepEditing);
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));
    fireEvent.click(screen.getByRole('button', { name: 'Bỏ thay đổi' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('silences a delayed save error after the selected service context changes', async () => {
    const pending = deferredResponse();
    const calls = api((call) => {
      if (call.path === '/inventory/products') return json(emptyProducts);
      if (call.method === 'GET' && call.path === normPath(a.id)) return json(oneLineNormSet());
      if (call.method === 'PUT' && call.path === normPath(a.id)) return pending.promise;
      return undefined;
    });
    const onOpenChange = vi.fn();
    const onSaved = vi.fn();
    const onAccessError = vi.fn();
    const queryClient = client();
    const view = renderDialog(
      {
        initialNorms: oneLineNormSet(),
        onOpenChange,
        onSaved,
        onAccessError,
      },
      queryClient,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Lưu định mức' }));
    await waitFor(() => expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1));
    view.update({
      initialNorms: emptyNormSet(),
      serviceMetadata: { id: b.id, name: b.name, status: 'active' },
      onOpenChange,
      onSaved,
      onAccessError,
    });

    await act(async () => {
      pending.resolve(problem(403, 'PERMISSION_DENIED'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onAccessError).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('retains the draft and original version after 409, then compares and explicitly replaces from current data', async () => {
    const latest = oneLineNormSet(mask, 4, '9.000');
    let normReads = 0;
    const calls = api((call) => {
      if (call.path === '/inventory/products')
        return json({ items: [serum, mask], nextCursor: null });
      if (call.path === normPath(a.id) && call.method === 'GET') {
        normReads += 1;
        return json(normReads === 1 ? oneLineNormSet() : latest);
      }
      if (call.path === normPath(a.id) && call.method === 'PUT')
        return problem(409, 'VERSION_CONFLICT');
      return undefined;
    });
    renderEditor(<DialogHarness initialNorms={oneLineNormSet()} />);
    const quantity = await screen.findByRole('textbox', { name: 'Số lượng vật tư 1' });
    fireEvent.change(quantity, { target: { value: '7,25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu định mức' }));

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Dữ liệu vừa thay đổi ở nơi khác',
    );
    expect((quantity as HTMLInputElement).value).toBe('7,25');
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      expectedVersion: 0,
      lines: [{ productId: serum.id, quantity: '7.250' }],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Tải định mức mới để so sánh' }));
    expect(await screen.findByText('Phiên bản 4')).toBeTruthy();
    expect(screen.getByText('Mặt nạ dưỡng ẩm · 9.000 ml')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Thay bằng bản hiện tại' }));
    expect(await screen.findByRole('button', { name: 'Giữ bản đang sửa' })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Giữ bản đang sửa' }).classList.contains('bg-brand'),
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Giữ bản đang sửa' }));
    expect(
      (screen.getByRole('textbox', { name: 'Số lượng vật tư 1' }) as HTMLInputElement).value,
    ).toBe('7,25');
    fireEvent.click(screen.getByRole('button', { name: 'Thay bằng bản hiện tại' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận thay định mức hiện tại' }));
    expect(
      (screen.getByRole('textbox', { name: 'Số lượng vật tư 1' }) as HTMLInputElement).value,
    ).toBe('9,000');
    expect(screen.getByRole('combobox', { name: 'Vật tư dòng 1: Mặt nạ dưỡng ẩm' })).toBeTruthy();
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
  });

  it('keeps a typed draft when service metadata changes', async () => {
    const calls = api((call) => {
      if (call.path === '/inventory/products') return json(emptyProducts);
      if (call.path === normPath(a.id) && call.method === 'GET') return json(oneLineNormSet());
      if (call.path === normPath(a.id) && call.method === 'PUT')
        return json(oneLineNormSet(serum, 1, '3.750'));
      return undefined;
    });
    const queryClient = client();
    const view = renderDialog({ initialNorms: oneLineNormSet() }, queryClient);
    const quantity = await screen.findByRole('textbox', { name: 'Số lượng vật tư 1' });
    fireEvent.change(quantity, { target: { value: '3,75' } });
    view.update({
      initialNorms: oneLineNormSet(mask, 19),
      serviceMetadata: { ...service, name: 'Dịch vụ đổi tên', status: 'archived' },
    });

    expect(
      await screen.findByText('Vật tư cần dùng cho mỗi lần thực hiện Dịch vụ đổi tên.'),
    ).toBeTruthy();
    expect(screen.getByText('Đã lưu trữ')).toBeTruthy();
    expect(
      (screen.getByRole('textbox', { name: 'Số lượng vật tư 1' }) as HTMLInputElement).value,
    ).toBe('3,75');
    fireEvent.click(screen.getByRole('button', { name: 'Lưu định mức' }));
    await waitFor(() => expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1));
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      expectedVersion: 0,
      lines: [{ productId: serum.id, quantity: '3.750' }],
    });
  });
});
