// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/kho/dinh-muc/page';
import { useAuthSession } from '../lib/auth/auth-provider';
import type { AuthSession } from '../lib/auth/session';
import type { Me } from '../lib/auth/use-me';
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

afterEach(() => {
  cleanup();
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
