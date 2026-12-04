// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState, useSyncExternalStore } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/kho/dinh-muc/page';
import { useAuthSession } from '../lib/auth/auth-provider';
import type { AuthSession } from '../lib/auth/session';
import type { Me } from '../lib/auth/use-me';
import {
  normProductsKey,
  serviceNormsKey,
  useCurrentInventoryContext,
  useNormProducts,
  usePutServiceNorms,
  type CurrentContextGuard,
  type PutNormSetBody,
  type ServiceNormMutationCallbacks,
} from '../lib/inventory/norms';
import { INVENTORY_QUERY_KEY } from '../lib/inventory/queries';
import {
  json,
  mockApi,
  ownerMe,
  problem,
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
    '#1497 updates the selected service name and badge on matching refetch (%s to %s)',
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
