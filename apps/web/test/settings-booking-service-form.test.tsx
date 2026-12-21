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
const SLOT = 'https://storage.test/slot';
const NONE = { all: false, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'booking.settings': { ...NONE, all: true } },
};
const manager = {
  ...managerMe,
  permissions: { 'booking.settings': { ...NONE, branchIds: [uid(2)] } },
};
const service: Service = {
  id: uid(40),
  name: 'Peel cũ',
  imageUrl: null,
  hasImage: false,
  category: null,
  description: null,
  durationMinutes: 45,
  cleanupMinutes: 15,
  priceVnd: 350000,
  requiresDoctor: false,
  resourceKind: 'room',
  sortOrder: 0,
  status: 'active',
  version: 3,
  updatedAt: '2026-11-19T00:00:00.000Z',
};

function setup({
  me = owner as unknown,
  items = [service],
  writeError,
  client,
  image,
}: {
  me?: unknown;
  items?: Service[];
  writeError?: Response;
  client?: QueryClient;
  image?: { conflict?: boolean; storage?: () => Response };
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
    if (call.path === '/services' && call.method === 'GET') return json({ items: current });
    if (call.path === '/services/image-uploads')
      return json({
        url: SLOT,
        fields: { key: 'k' },
        uploadKey: 'up-1',
        expiresAt: '2026-12-20T00:00:00Z',
      });
    if (call.path === '/slot') return image?.storage?.() ?? new Response(null, { status: 204 });
    if (call.path.endsWith('/image') && call.method === 'POST') {
      if (image?.conflict) return problem(409, 'VERSION_CONFLICT');
      const item = current.find((row) => call.path === `/services/${row.id}/image`)!;
      const updated = {
        ...item,
        hasImage: true,
        imageUrl: 'https://cdn.test/s.png',
        version: item.version + 1,
      };
      current = current.map((row) => (row.id === item.id ? updated : row));
      return json(updated);
    }
    if (call.path.endsWith('/image/remove') && call.method === 'POST') {
      const item = current.find((row) => call.path === `/services/${row.id}/image/remove`)!;
      const updated = {
        ...item,
        hasImage: false,
        imageUrl: null,
        version: item.version + 1,
      };
      current = current.map((row) => (row.id === item.id ? updated : row));
      return json(updated);
    }
    if (call.method === 'POST' || call.method === 'PATCH') {
      if (writeError) return writeError.clone();
      const existing = current.find((row) => call.path === `/services/${row.id}`);
      const saved =
        call.method === 'PATCH' && existing
          ? ({ ...existing, ...call.body, version: existing.version + 1 } as Service)
          : ({ ...service, ...call.body, version: 4 } as Service);
      current =
        call.method === 'POST'
          ? [...current, saved]
          : current.map((row) => (row.id === saved.id ? saved : row));
      return json(saved);
    }
    return undefined;
  });
  renderScreen(<BookingSettingsPage />, client);
  return calls;
}
const writes = (calls: Call[]) => calls.filter((c) => c.method === 'POST' || c.method === 'PATCH');
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
const png = () => new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });
const pick = (dialog: HTMLElement, file: File) =>
  fireEvent.change(within(dialog).getByLabelText('Tải ảnh lên'), { target: { files: [file] } });
async function add() {
  const button = await screen.findByRole('button', { name: 'Thêm dịch vụ' });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
  return screen.findByRole('dialog', { name: 'Thêm dịch vụ' });
}
async function edit() {
  await screen.findByText(service.name);
  fireEvent.click(
    within(screen.getByText(service.name).closest('li')!).getByRole('button', { name: 'Sửa' }),
  );
  return screen.findByRole('dialog', { name: 'Sửa dịch vụ' });
}

describe('booking service form', () => {
  it('creates a complete service and invalidates both catalogues', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls = setup({ items: [], client });
    await add();
    client.setQueryData(['settings', 'booking', 'branch-services', uid(2)], []);
    change('Tên dịch vụ', 'Peel');
    change('Thời lượng (phút)', '45');
    change('Dọn phòng (phút)', '15');
    change('Giá tham khảo (VNĐ, tùy chọn)', '350000');
    fireEvent.click(screen.getByLabelText('Cần bác sỹ'));
    change('Loại tài nguyên', 'room');
    expect(
      screen.getByText('Chỉ hiện cho khách ở trang công khai, không dùng để tính tiền'),
    ).toBeTruthy();
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]).toMatchObject({ method: 'POST', path: '/services' });
    expect(writes(calls)[0]!.body).toEqual({
      name: 'Peel',
      category: null,
      description: null,
      durationMinutes: 45,
      cleanupMinutes: 15,
      priceVnd: 350000,
      requiresDoctor: true,
      resourceKind: 'room',
      sortOrder: 0,
    });
    expect(await screen.findByText('Đã lưu')).toBeTruthy();
    expect(calls.filter((c) => c.method === 'GET' && c.path === '/services')).toHaveLength(2);
    expect(
      client.getQueryState(['settings', 'booking', 'branch-services', uid(2)])?.isInvalidated,
    ).toBe(true);
  });

  it('sends null for an empty price and no resource, with the default duration', async () => {
    const calls = setup({ items: [] });
    await add();
    change('Tên dịch vụ', 'Massage');
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)[0]!.body).toMatchObject({
      priceVnd: null,
      resourceKind: null,
      durationMinutes: 60,
      cleanupMinutes: 0,
      sortOrder: 0,
    });
  });

  it.each([
    ['Tên dịch vụ', ''],
    ['Tên dịch vụ', 'a'.repeat(121)],
    ['Thời lượng (phút)', '7'],
    ['Thời lượng (phút)', '605'],
    ['Dọn phòng (phút)', '121'],
    ['Giá tham khảo (VNĐ, tùy chọn)', '-5'],
    ['Giá tham khảo (VNĐ, tùy chọn)', 'abc'],
    ['Nhóm', 'a'.repeat(61)],
    ['Mô tả', 'a'.repeat(501)],
    ['Thứ tự', '0.5'],
  ])('rejects invalid %s = %s with an associated field error', async (label, value) => {
    const calls = setup({ items: [] });
    await add();
    change('Tên dịch vụ', 'Peel');
    change(label, value);
    save();
    const field = screen.getByLabelText(label);
    await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'));
    const ids = field.getAttribute('aria-describedby')!.split(' ');
    expect(
      ids.some((id) => document.getElementById(id)?.textContent?.includes('Dữ liệu chưa hợp lệ.')),
    ).toBe(true);
    expect(document.activeElement).toBe(field);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
  });

  it.each(['5', '600'])('accepts the duration boundary %s', async (duration) => {
    const calls = setup({ items: [] });
    await add();
    change('Tên dịch vụ', 'Peel');
    change('Thời lượng (phút)', duration);
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)[0]!.body.durationMinutes).toBe(Number(duration));
  });

  it('patches only the cleared price and version', async () => {
    const calls = setup();
    await edit();
    change('Giá tham khảo (VNĐ, tùy chọn)', '');
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]).toMatchObject({
      method: 'PATCH',
      path: `/services/${service.id}`,
    });
    expect(writes(calls)[0]!.body).toEqual({ version: 3, priceVnd: null });
  });

  it('closes an unchanged edit without a request', async () => {
    const calls = setup();
    await edit();
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(0);
  });

  it('validates edits before calling PATCH', async () => {
    const calls = setup();
    await edit();
    change('Thời lượng (phút)', '7');
    save();
    expect(screen.getByLabelText('Thời lượng (phút)').getAttribute('aria-invalid')).toBe('true');
    expect(writes(calls)).toHaveLength(0);
  });

  it.each([
    [409, 'SERVICE_NAME_TAKEN', 'Tên này đã được dùng.'],
    [409, 'SERVICE_LIMIT_REACHED', 'Đã đạt số lượng tối đa.'],
    [409, 'VERSION_CONFLICT', 'Cài đặt vừa được người khác sửa. Hãy tải lại.'],
    [422, 'PERFORMER_NOT_QUALIFIED', 'Chỉ bác sỹ mới làm được dịch vụ này.'],
  ])('keeps the form and draft on %s %s', async (status, code, message) => {
    const calls = setup({ writeError: problem(status, code) });
    await edit();
    change('Tên dịch vụ', 'Peel mới');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Cần bác sỹ' }));
    save();
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect((screen.getByLabelText('Tên dịch vụ') as HTMLInputElement).value).toBe('Peel mới');
    expect((screen.getByRole('checkbox', { name: 'Cần bác sỹ' }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(writes(calls)).toHaveLength(1);
    if (code === 'VERSION_CONFLICT') {
      const before = calls.filter((c) => c.path === '/services' && c.method === 'GET').length;
      fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
      await waitFor(() =>
        expect(calls.filter((c) => c.path === '/services' && c.method === 'GET')).toHaveLength(
          before + 1,
        ),
      );
      expect(writes(calls)).toHaveLength(1);
    }
  });

  it('disables adding at the active cap even when filtered, and still allows editing', async () => {
    setup({
      items: Array.from({ length: 300 }, (_, i) => ({
        ...service,
        id: uid(i + 100),
        name: `DV ${i}`,
      })),
    });
    await screen.findByRole('heading', { name: 'Dịch vụ (300/300)' });
    change('Tìm dịch vụ', 'DV 299');
    expect(
      (screen.getByRole('button', { name: 'Thêm dịch vụ' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText('Đã đủ 300 dịch vụ')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    expect(await screen.findByRole('dialog', { name: 'Sửa dịch vụ' })).toBeTruthy();
  });

  it('does not count archived services towards the cap', async () => {
    setup({
      items: Array.from({ length: 300 }, (_, i) => ({
        ...service,
        id: uid(i + 100),
        name: `DV ${i}`,
        status: i === 0 ? 'archived' : 'active',
      })),
    });
    await screen.findByRole('heading', { name: 'Dịch vụ (299/300)' });
    expect(
      (screen.getByRole('button', { name: 'Thêm dịch vụ' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('cancels and opens a fresh draft next time', async () => {
    const calls = setup();
    const dialog = await add();
    change('Tên dịch vụ', 'Bỏ qua');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await add();
    expect((screen.getByLabelText('Tên dịch vụ') as HTMLInputElement).value).toBe('');
    expect(writes(calls)).toHaveLength(0);
  });

  it('hides the card and add/edit actions from a branch manager', async () => {
    const calls = setup({ me: manager });
    await screen.findByRole('region', { name: 'Đặt lịch trực tuyến' });
    expect(screen.queryByRole('heading', { name: /^Dịch vụ \(/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Thêm dịch vụ' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sửa' })).toBeNull();
    expect(calls.filter((c) => c.path === '/services')).toHaveLength(0);
  });

  it('create mode shows the save-first hint and no file input', async () => {
    setup({ items: [] });
    const dialog = await add();
    expect(within(dialog).getByText('Lưu dịch vụ trước, rồi chọn Sửa để thêm ảnh.')).toBeTruthy();
    expect(within(dialog).queryByLabelText('Tải ảnh lên')).toBeNull();
  });

  it('uploads, stores and associates with the current version, then saves with the new version', async () => {
    const calls = setup();
    const dialog = await edit();
    pick(dialog, png());
    await screen.findByText('Đã lưu ảnh dịch vụ');
    const imageCalls = calls.filter((c) => c.path.includes('/image') || c.path === '/slot');
    expect(imageCalls.map((c) => c.path)).toEqual([
      '/services/image-uploads',
      '/slot',
      `/services/${service.id}/image`,
    ]);
    expect(imageCalls[0]!.body).toEqual({ contentType: 'image/png' });
    expect(imageCalls[2]!.body).toEqual({ uploadKey: 'up-1', version: 3 });
    expect(await within(dialog).findByRole('img', { name: service.name })).toBeTruthy();
    change('Tên dịch vụ', 'Peel mới');
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.body).toMatchObject({ version: 4, name: 'Peel mới' });
  });

  it('shows the conflict message and reload action when association returns VERSION_CONFLICT', async () => {
    setup({ image: { conflict: true } });
    const dialog = await edit();
    pick(dialog, png());
    await waitFor(() =>
      expect(
        within(dialog).getAllByText('Cài đặt vừa được người khác sửa. Hãy tải lại.').length,
      ).toBeGreaterThan(0),
    );
    expect(within(dialog).getByRole('button', { name: 'Tải lại' })).toBeTruthy();
  });

  it('removes the image after confirmation with the current version', async () => {
    const calls = setup({
      items: [{ ...service, hasImage: true, imageUrl: 'https://cdn.test/s.png' }],
    });
    const dialog = await edit();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gỡ ảnh' }));
    const confirm = await screen.findByRole('dialog', { name: 'Gỡ ảnh dịch vụ?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Gỡ ảnh' }));
    await screen.findByText('Đã gỡ ảnh dịch vụ');
    expect(calls.find((c) => c.path.endsWith('/image/remove'))!.body).toEqual({ version: 3 });
  });
});
