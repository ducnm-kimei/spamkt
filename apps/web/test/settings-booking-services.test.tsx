// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import type { components } from '../lib/api/schema';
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

type Service = components['schemas']['BookingServiceDto'];
const NONE = { all: false, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'booking.settings': { ...NONE, all: true } },
};
const manager = {
  ...managerMe,
  permissions: { 'booking.settings': { ...NONE, branchIds: [uid(2)] } },
};
const a: Service = {
  id: uid(40),
  name: 'Peel da A',
  imageUrl: null,
  hasImage: false,
  category: null,
  description: null,
  durationMinutes: 45,
  cleanupMinutes: 10,
  priceVnd: 350000,
  requiresDoctor: true,
  resourceKind: 'room',
  sortOrder: 0,
  status: 'active',
  version: 3,
  updatedAt: '2026-11-19T00:00:00.000Z',
};
const b: Service = {
  ...a,
  id: uid(41),
  name: 'Chăm sóc da B',
  priceVnd: null,
  requiresDoctor: false,
  resourceKind: null,
  version: 1,
};
const c: Service = { ...a, id: uid(42), name: 'Massage C', status: 'archived', version: 2 };

function setup({
  me = owner as unknown,
  items = [a, b, c],
  loadError,
  writeError,
  client,
}: {
  me?: unknown;
  items?: Service[];
  loadError?: Response;
  writeError?: Response;
  client?: QueryClient;
} = {}) {
  let current = [...items];
  const calls = mockApi((call: Call) => {
    if (call.path === '/me') return json(me);
    if (call.path === '/tenant')
      return json({
        id: uid(70),
        name: 'Spa Hoa Mai',
        slug: 'hoamai',
        logoUrl: null,
        defaultHostname: 'hoamai.spa.localhost',
        settings: { loginOtp: 'off', brandColor: 'teal' },
      });
    if (call.path === '/services' && call.method === 'GET')
      return loadError?.clone() ?? json({ items: current });
    if (call.path.startsWith('/services/') && call.method === 'PATCH') {
      if (writeError) return writeError.clone();
      const item = current.find((service) => call.path === `/services/${service.id}`)!;
      const updated = { ...item, ...call.body, version: item.version + 1 } as Service;
      current = current.map((service) => (service.id === item.id ? updated : service));
      return json(updated);
    }
    return undefined;
  });
  renderScreen(<BookingSettingsPage />, client);
  return calls;
}

const gets = (calls: Call[]) => calls.filter((call) => call.path === '/services');
const patches = (calls: Call[]) => calls.filter((call) => call.method === 'PATCH');
const row = (name: string) => screen.getByText(name).closest('li')!;
const archived = () =>
  fireEvent.change(screen.getByRole('combobox', { name: 'Trạng thái' }), {
    target: { value: 'archived' },
  });
async function askArchive() {
  await screen.findByText(a.name);
  fireEvent.click(within(row(a.name)).getByRole('button', { name: 'Lưu trữ' }));
  return screen.findByRole('dialog', { name: 'Lưu trữ dịch vụ?' });
}

describe('booking services list', () => {
  it('loads all statuses for an owner and displays active services and prices', async () => {
    const calls = setup();
    await screen.findByText(a.name);
    expect(gets(calls)).toHaveLength(1);
    expect(gets(calls)[0]!.search).toBe('?includeArchived=true');
    expect(screen.getByRole('heading', { level: 3, name: 'Dịch vụ (2/300)' })).toBeTruthy();
    expect(screen.getByText(b.name)).toBeTruthy();
    expect(screen.queryByText(c.name)).toBeNull();
    expect(within(row(a.name)).getByText('350.000đ')).toBeTruthy();
    expect(within(row(b.name)).getByText('Chưa có giá')).toBeTruthy();
    expect(within(row(a.name)).getByText('45 phút · dọn 10 phút')).toBeTruthy();
    expect(within(row(a.name)).getByText('Cần bác sỹ')).toBeTruthy();
    expect(within(row(a.name)).getByText('Phòng')).toBeTruthy();
    expect(within(row(b.name)).queryByText('Cần bác sỹ')).toBeNull();
    expect(within(row(b.name)).getByText('Không cần')).toBeTruthy();
  });

  it('shows a lazy thumbnail only for services that have an imageUrl', async () => {
    setup({
      items: [{ ...a, imageUrl: 'https://cdn.test/a.png', hasImage: true }, b, c],
    });
    await screen.findByText(a.name);
    const img = row(a.name).querySelector('img');
    expect(img).toBeTruthy();
    expect(img!.getAttribute('src')).toBe('https://cdn.test/a.png');
    expect(img!.getAttribute('alt')).toBe('');
    expect(img!.getAttribute('loading')).toBe('lazy');
    expect(img!.getAttribute('width')).toBe('48');
    expect(img!.getAttribute('height')).toBe('48');
    expect(row(b.name).querySelector('img')).toBeNull();
    expect(row(b.name).querySelector('[aria-hidden="true"].h-12.w-12')).toBeTruthy();
  });

  it('filters archived services with a restore action', async () => {
    setup();
    await screen.findByText(a.name);
    archived();
    expect(screen.getByText(c.name)).toBeTruthy();
    expect(screen.queryByText(a.name)).toBeNull();
    expect(screen.queryByText(b.name)).toBeNull();
    expect(within(row(c.name)).getByRole('button', { name: 'Khôi phục' })).toBeTruthy();
  });

  it('searches names without case sensitivity', async () => {
    setup();
    await screen.findByText(a.name);
    fireEvent.change(screen.getByRole('textbox', { name: 'Tìm dịch vụ' }), {
      target: { value: 'peel' },
    });
    expect(screen.getByText(a.name)).toBeTruthy();
    expect(screen.queryByText(b.name)).toBeNull();
    expect(screen.queryByText(c.name)).toBeNull();
  });

  it('archives the version read and refetches services and branch services', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls = setup({ client });
    const dialog = await askArchive();
    // Establishing the signed-in session clears any cache seeded before render.
    client.setQueryData(['settings', 'booking', 'branch-services', uid(2)], []);
    expect(patches(calls)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu trữ' }));
    await waitFor(() => expect(screen.queryByText(a.name)).toBeNull());
    expect(patches(calls)).toHaveLength(1);
    expect(patches(calls)[0]).toMatchObject({
      path: `/services/${a.id}`,
      body: { version: 3, status: 'archived' },
    });
    expect(patches(calls)[0]!.body).toEqual({ version: 3, status: 'archived' });
    expect(gets(calls)).toHaveLength(2);
    expect(screen.getByRole('heading', { level: 3, name: 'Dịch vụ (1/300)' })).toBeTruthy();
    expect(await screen.findByText('Đã lưu')).toBeTruthy();
    expect(
      client.getQueryState(['settings', 'booking', 'branch-services', uid(2)])?.isInvalidated,
    ).toBe(true);
  });

  it('cancels archiving without sending a patch', async () => {
    const calls = setup();
    const dialog = await askArchive();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patches(calls)).toHaveLength(0);
    expect(screen.getByText(a.name)).toBeTruthy();
  });

  it('keeps an archived service when restoring fails with a taken name', async () => {
    const calls = setup({ writeError: problem(409, 'SERVICE_NAME_TAKEN') });
    await screen.findByText(a.name);
    archived();
    fireEvent.click(within(row(c.name)).getByRole('button', { name: 'Khôi phục' }));
    expect(await screen.findByText('Tên này đã được dùng.')).toBeTruthy();
    expect(patches(calls)[0]!.body).toEqual({ version: 2, status: 'active' });
    expect(screen.getByText(c.name)).toBeTruthy();
    expect(within(row(c.name)).getByRole('button', { name: 'Khôi phục' })).toBeTruthy();
    expect(gets(calls)).toHaveLength(1);
  });

  it('shows version conflicts and lets the user reload without retrying the write', async () => {
    const calls = setup({ writeError: problem(409, 'VERSION_CONFLICT') });
    const dialog = await askArchive();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu trữ' }));
    expect(await screen.findByText('Cài đặt vừa được người khác sửa. Hãy tải lại.')).toBeTruthy();
    expect(screen.getByText(a.name)).toBeTruthy();
    const before = gets(calls).length;
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => expect(gets(calls)).toHaveLength(before + 1));
    expect(patches(calls)).toHaveLength(1);
  });

  it('counts all 300 active services before applying filters', async () => {
    setup({
      items: Array.from({ length: 300 }, (_, i) => ({ ...a, id: String(i), name: `DV ${i}` })),
    });
    expect(await screen.findByRole('heading', { name: 'Dịch vụ (300/300)' })).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'Tìm dịch vụ' }), {
      target: { value: 'DV 299' },
    });
    expect(screen.getByRole('heading', { name: 'Dịch vụ (300/300)' })).toBeTruthy();
  });

  it('shows an empty state for an empty list', async () => {
    setup({ items: [] });
    expect(await screen.findByText('Chưa có dịch vụ nào.')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 3, name: 'Dịch vụ (0/300)' })).toBeTruthy();
  });

  it('shows a forbidden notice and retries loading', async () => {
    const calls = setup({ loadError: problem(403, 'FORBIDDEN') });
    expect(await screen.findByText('Bạn không có quyền sửa mục này.')).toBeTruthy();
    expect(screen.queryByText('Chưa có dịch vụ nào.')).toBeNull();
    const before = gets(calls).length;
    const servicesCard = screen
      .getByRole('heading', { level: 3, name: /^Dịch vụ \(/ })
      .closest<HTMLElement>('[data-slot="card"]')!;
    fireEvent.click(within(servicesCard).getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(gets(calls)).toHaveLength(before + 1));
  });

  it('does not mount or fetch the services card for a branch manager', async () => {
    const calls = setup({ me: manager });
    await screen.findByRole('region', { name: 'Đặt lịch trực tuyến' });
    expect(screen.queryByRole('heading', { name: /^Dịch vụ \(/ })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Tìm dịch vụ' })).toBeNull();
    expect(gets(calls)).toHaveLength(0);
  });
});

describe('formatVnd', () => {
  it.each([
    [0, '0đ'],
    [1200000, '1.200.000đ'],
    [null, ''],
  ])('formats %s as %s', async (value, expected) => {
    const { formatVnd } = await import('../lib/booking/services');
    expect(formatVnd(value)).toBe(expected);
  });
});
