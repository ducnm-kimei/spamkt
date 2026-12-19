// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { polyfillDialog, problem } from './helpers/api-harness';
import {
  manager,
  noAccess,
  pkgGets,
  pkgOf,
  pkgPatches,
  pkgCalls,
  services,
  setup,
  svc,
} from './helpers/package-catalog-setup';

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));
beforeAll(polyfillDialog);
beforeEach(() => {
  window.history.replaceState(null, '', '#booking-setup-services');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const row = (name: string) => screen.getByText(name).closest('li')!;
const filter = (value: string) =>
  fireEvent.change(screen.getByRole('combobox', { name: 'Trạng thái gói' }), {
    target: { value },
  });

describe('package catalogue panel permissions', () => {
  it('owner with scope all sees the heading and rows', async () => {
    const calls = setup();
    await screen.findByText('Gói 50');
    expect(pkgGets(calls)).toHaveLength(1);
    expect(pkgGets(calls)[0]!.search).toBe('?includeArchived=true');
    expect(screen.getByRole('heading', { level: 3, name: 'Gói dịch vụ (1/100)' })).toBeTruthy();
    expect(within(row('Gói 50')).getByText('Chăm sóc da ×6 · Điều trị ×4')).toBeTruthy();
    expect(within(row('Gói 50')).getByText('1.500.000đ')).toBeTruthy();
    expect(screen.queryByText('Gói cũ')).toBeNull();
  });

  it('a branch-scoped manager never sees the card or calls the API', async () => {
    const calls = setup({ me: manager });
    await waitFor(() => expect(calls.some((c) => c.path === '/me')).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole('heading', { name: /Gói dịch vụ/ })).toBeNull();
    expect(pkgCalls(calls)).toHaveLength(0);
  });

  it('without booking.settings shows no access and no calls', async () => {
    const calls = setup({ me: noAccess });
    await screen.findByText('Bạn chưa có quyền truy cập');
    expect(pkgCalls(calls)).toHaveLength(0);
  });
});

describe('package catalogue panel states', () => {
  it('shows forbidden on a 403 list and retries', async () => {
    const calls = setup({ loadError: () => problem(403, 'FORBIDDEN') });
    await screen.findByText('Bạn không có quyền quản lý gói dịch vụ.');
    const card = screen
      .getByRole('heading', { level: 3, name: /^Gói dịch vụ \(/ })
      .closest<HTMLElement>('[data-slot="card"]')!;
    fireEvent.click(within(card).getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(pkgGets(calls)).toHaveLength(2));
  });

  it('shows gone on a 404 list', async () => {
    setup({ loadError: () => problem(404, 'NOT_FOUND') });
    await screen.findByText('Gói không còn hoặc ngoài phạm vi của bạn.');
  });

  it('shows gone on a 404 PATCH', async () => {
    setup({ writeError: () => problem(404, 'NOT_FOUND') });
    await screen.findByText('Gói 50');
    fireEvent.click(within(row('Gói 50')).getByRole('button', { name: 'Lưu trữ' }));
    const dialog = await screen.findByRole('dialog', { name: 'Lưu trữ gói?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu trữ' }));
    await screen.findByText('Gói không còn hoặc ngoài phạm vi của bạn.');
  });

  it('shows conflict on 409 VERSION_CONFLICT, reloads without resending', async () => {
    const calls = setup({ writeError: () => problem(409, 'VERSION_CONFLICT') });
    await screen.findByText('Gói 50');
    fireEvent.click(within(row('Gói 50')).getByRole('button', { name: 'Lưu trữ' }));
    const dialog = await screen.findByRole('dialog', { name: 'Lưu trữ gói?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu trữ' }));
    await screen.findByText('Gói vừa được người khác sửa. Hãy tải lại.');
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => expect(pkgGets(calls)).toHaveLength(2));
    expect(pkgPatches(calls)).toHaveLength(1);
  });

  it('archives with only version and status, then toasts', async () => {
    const calls = setup();
    await screen.findByText('Gói 50');
    fireEvent.click(within(row('Gói 50')).getByRole('button', { name: 'Lưu trữ' }));
    const dialog = await screen.findByRole('dialog', { name: 'Lưu trữ gói?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu trữ' }));
    await screen.findByText('Đã lưu gói');
    expect(pkgPatches(calls)[0]!.body).toEqual({ version: 2, status: 'archived' });
  });

  it('restores without a confirm dialog and lists archived without Sửa', async () => {
    const calls = setup();
    await screen.findByText('Gói 50');
    filter('archived');
    const archivedRow = row('Gói cũ');
    expect(within(archivedRow).queryByRole('button', { name: 'Sửa' })).toBeNull();
    fireEvent.click(within(archivedRow).getByRole('button', { name: 'Khôi phục' }));
    await waitFor(() => expect(pkgPatches(calls)).toHaveLength(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(pkgPatches(calls)[0]!.body).toEqual({ version: 2, status: 'active' });
  });

  it('shows the limit text when restoring at 100 active', async () => {
    setup({ writeError: () => problem(409, 'SERVICE_PACKAGE_LIMIT_REACHED') });
    await screen.findByText('Gói 50');
    filter('archived');
    fireEvent.click(within(row('Gói cũ')).getByRole('button', { name: 'Khôi phục' }));
    await screen.findByText('Đã đạt tối đa 100 gói đang dùng.');
  });

  it('warns when a package holds an archived service', async () => {
    setup({
      items: [
        pkgOf(50, {
          items: [
            {
              serviceId: svc(46, 'x').id,
              serviceName: 'Peel cũ',
              serviceStatus: 'archived',
              sessionsIncluded: 2,
            },
          ],
        }),
      ],
    });
    await screen.findByText('Gói có dịch vụ đã lưu trữ, nên sửa lại trước khi bán.');
  });

  it('shows the empty text', async () => {
    setup({ items: [] });
    await screen.findByText('Chưa có gói dịch vụ nào.');
  });

  it('shows a loading status while the list is pending', async () => {
    setup({ loadError: () => new Promise<Response>(() => undefined) });
    expect(await screen.findByRole('status', { name: 'Đang tải gói dịch vụ' })).toBeTruthy();
  });

  it('disables Thêm gói at 100 active packages', async () => {
    const items = Array.from({ length: 100 }, (_, i) => pkgOf(100 + i, { name: `G${i}` }));
    setup({ items, serviceList: services });
    await screen.findByText('Gói dịch vụ (100/100)');
    expect(screen.getByRole('button', { name: 'Thêm gói' })).toHaveProperty('disabled', true);
    expect(screen.getByText('Đã đủ 100 gói đang dùng.')).toBeTruthy();
  });
});
