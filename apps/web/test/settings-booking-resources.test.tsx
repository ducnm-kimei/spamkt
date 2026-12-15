// @vitest-environment jsdom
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
  window.history.replaceState(null, '', '#booking-setup-resources');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

type Resource = components['schemas']['BookingResourceDto'];
const NONE = { all: false, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'booking.settings': { ...NONE, all: true } },
};
const manager = {
  ...managerMe,
  permissions: { 'booking.settings': { ...NONE, branchIds: [uid(2)] } },
};
const noBookingAccess = { ...managerMe, permissions: {} };
const room: Resource = {
  id: uid(40),
  branchId: uid(2),
  name: 'Phòng VIP 1',
  kind: 'room',
  capacity: 1,
  status: 'active',
  version: 4,
};
const archived: Resource = {
  ...room,
  id: uid(41),
  name: 'Giường cũ',
  kind: 'bed',
  status: 'archived',
};

async function setup({
  me = owner,
  items = [room],
  writeError,
}: {
  me?: unknown;
  items?: Resource[];
  writeError?: Response;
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
    if (call.method === 'GET' && call.path === '/tenant/booking')
      return json({
        publicEnabled: false,
        consentTextVersion: null,
        overlapPolicy: 'block',
        startMode: 'step',
        reminders: { reminder_24h: true, reminder_2h: true },
        messageTemplates: {
          received: { text: 'Tin mặc định', isDefault: true },
          confirmed: { text: 'Tin mặc định', isDefault: true },
          proposed: { text: 'Tin mặc định', isDefault: true },
          rejected: { text: 'Tin mặc định', isDefault: true },
          reminder_24h: { text: 'Tin mặc định', isDefault: true },
          reminder_2h: { text: 'Tin mặc định', isDefault: true },
        },
      } satisfies components['schemas']['BookingSettingsDto']);
    if (call.path.endsWith('/booking-settings/checklist'))
      return json({ branchId: call.path.split('/')[2], items: [] });
    if (call.path === '/services' && call.method === 'GET') return json({ items: [] });
    if (call.path.endsWith('/services') && call.method === 'GET') return json({ items: [] });
    if (call.method === 'GET' && /^\/branches\/[^/]+\/staff-skills$/.test(call.path))
      return json({ items: [] });
    if (call.method === 'GET' && call.path.endsWith('/booking-settings'))
      return json({
        branchId: call.path.split('/')[2]!,
        version: 0,
        minLeadMinutes: 60,
        maxAdvanceDays: 14,
        slotStepMinutes: 15,
        useShifts: false,
        openingHours: [],
        closures: [],
      } satisfies components['schemas']['BranchBookingSettingsDto']);
    if (call.path.match(/^\/branches\/[^/]+\/resources$/) && call.method === 'GET')
      return json({ items: current });
    if (call.path.match(/^\/branches\/[^/]+\/resources$/) && call.method === 'POST') {
      if (writeError) return writeError.clone();
      const created = {
        ...room,
        id: uid(42),
        ...call.body,
        branchId: call.path.split('/')[2],
      } as Resource;
      current = [...current, created];
      return json(created);
    }
    if (call.path.match(/^\/branches\/[^/]+\/resources\/[^/]+$/) && call.method === 'PATCH') {
      if (writeError) return writeError.clone();
      const id = call.path.split('/').at(-1);
      const found = current.find((item) => item.id === id)!;
      const updated = { ...found, ...call.body, version: found.version + 1 } as Resource;
      current = current.map((item) => (item.id === id ? updated : item));
      return json(updated);
    }
    return undefined;
  });
  renderScreen(<BookingSettingsPage />);
  if (me !== noBookingAccess) {
    fireEvent.click(await screen.findByText('Chi tiết từng chỗ (nâng cao)'));
  }
  return calls;
}

const resourceGets = (calls: Call[]) =>
  calls.filter((call) => call.method === 'GET' && call.path.endsWith('/resources'));
const resourceWrites = (calls: Call[]) =>
  calls.filter(
    (call) => ['POST', 'PATCH'].includes(call.method) && call.path.includes('/resources'),
  );
const row = (name: string) => screen.getByText(name).closest('li')!;
const openAdd = async () => {
  const button = await screen.findByRole('button', { name: 'Thêm tài nguyên' });
  await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  fireEvent.click(button);
  return screen.findByRole('dialog', { name: 'Thêm tài nguyên' });
};

describe('booking resources', () => {
  it('loads all resource statuses for the selected branch and follows branch changes', async () => {
    const calls = await setup({ items: [room, archived] });
    await screen.findByText(room.name);
    expect(resourceGets(calls)).toHaveLength(1);
    expect(resourceGets(calls)[0]).toMatchObject({
      path: `/branches/${uid(2)}/resources`,
      search: '?includeArchived=true',
    });
    expect(screen.getByText('Giường cũ')).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Cơ sở đang cấu hình' }), {
      target: { value: uid(3) },
    });
    await waitFor(() => expect(resourceGets(calls)).toHaveLength(2));
    expect(resourceGets(calls)[1]!.path).toBe(`/branches/${uid(3)}/resources`);
  });

  it('creates a room with only its name and kind', async () => {
    const calls = await setup({ items: [] });
    const dialog = await openAdd();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Tên tài nguyên' }), {
      target: { value: 'Phòng VIP 1' },
    });
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Loại tài nguyên' }), {
      target: { value: 'room' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Phòng VIP 1');
    expect(resourceWrites(calls)).toHaveLength(1);
    expect(resourceWrites(calls)[0]).toMatchObject({
      method: 'POST',
      path: `/branches/${uid(2)}/resources`,
      body: { name: 'Phòng VIP 1', kind: 'room' },
    });
    expect(resourceWrites(calls)[0]!.body).toEqual({ name: 'Phòng VIP 1', kind: 'room' });
  });

  it('shows the name-taken message when the server rejects a duplicate name', async () => {
    const calls = await setup({ items: [], writeError: problem(409, 'RESOURCE_NAME_TAKEN') });
    const dialog = await openAdd();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Tên tài nguyên' }), {
      target: { value: 'Phòng VIP 1' },
    });
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Loại tài nguyên' }), {
      target: { value: 'room' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Tên này đã được dùng.')).toBeTruthy();
    expect(resourceWrites(calls)).toHaveLength(1);
  });

  it.each([
    ['empty name', '', 'room'],
    ['name over 100 characters', 'x'.repeat(101), 'room'],
    ['missing kind', 'Phòng VIP 2', ''],
  ])('does not submit an invalid resource: %s', async (_case, name, kind) => {
    const calls = await setup({ items: [] });
    const dialog = await openAdd();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Tên tài nguyên' }), {
      target: { value: name },
    });
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Loại tài nguyên' }), {
      target: { value: kind },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Dữ liệu chưa hợp lệ.');
    expect(resourceWrites(calls)).toHaveLength(0);
  });

  it('accepts a name at the 100-character limit', async () => {
    const calls = await setup({ items: [] });
    const name = 'x'.repeat(100);
    const dialog = await openAdd();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Tên tài nguyên' }), {
      target: { value: name },
    });
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Loại tài nguyên' }), {
      target: { value: 'room' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText(name)).toBeTruthy();
    expect(resourceWrites(calls)[0]!.body).toEqual({ name, kind: 'room' });
  });

  it('patches only changed fields and includes the loaded version', async () => {
    const calls = await setup();
    await screen.findByText(room.name);
    fireEvent.click(within(row(room.name)).getByRole('button', { name: 'Sửa' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Tên tài nguyên' }), {
      target: { value: 'Phòng VIP mới' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Phòng VIP mới');
    expect(resourceWrites(calls)[0]).toMatchObject({
      method: 'PATCH',
      path: `/branches/${uid(2)}/resources/${room.id}`,
      body: { version: 4, name: 'Phòng VIP mới' },
    });
    expect(resourceWrites(calls)[0]!.body).toEqual({ version: 4, name: 'Phòng VIP mới' });
  });

  it('keeps an active row and shows a named notice when archiving an in-use resource fails', async () => {
    const calls = await setup({ writeError: problem(409, 'RESOURCE_IN_USE') });
    await screen.findByText(room.name);
    fireEvent.click(within(row(room.name)).getByRole('button', { name: 'Lưu trữ' }));
    const dialog = await screen.findByRole('dialog', { name: 'Lưu trữ tài nguyên?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu trữ' }));
    expect(await screen.findByText(/Không thể lưu trữ "Phòng VIP 1":/)).toBeTruthy();
    expect(
      screen.getByText('Còn lịch tương lai hoặc giữ chỗ đang dùng tài nguyên này.'),
    ).toBeTruthy();
    expect(within(row(room.name)).getByText('Đang dùng')).toBeTruthy();
    expect(resourceWrites(calls)[0]!.body).toEqual({ version: 4, status: 'archived' });
  });

  it('shows the same in-use notice when a resource kind change fails', async () => {
    const calls = await setup({ writeError: problem(409, 'RESOURCE_IN_USE') });
    await screen.findByText(room.name);
    fireEvent.click(within(row(room.name)).getByRole('button', { name: 'Sửa' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa' });
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Loại tài nguyên' }), {
      target: { value: 'bed' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText(/Không thể lưu trữ "Phòng VIP 1":/)).toBeTruthy();
    expect(
      screen.getByText('Còn lịch tương lai hoặc giữ chỗ đang dùng tài nguyên này.'),
    ).toBeTruthy();
    expect(within(row(room.name)).getByText('Đang dùng')).toBeTruthy();
    expect(resourceWrites(calls)[0]!.body).toEqual({ version: 4, kind: 'bed' });
  });

  it('shows the active resource limit when restoring is rejected', async () => {
    const calls = await setup({
      items: [archived],
      writeError: problem(409, 'RESOURCE_LIMIT_REACHED'),
    });
    await screen.findByText(archived.name);
    fireEvent.click(within(row(archived.name)).getByRole('button', { name: 'Khôi phục' }));
    expect(await screen.findByText('Đã đạt số lượng tối đa.')).toBeTruthy();
    expect(resourceWrites(calls)[0]!.body).toEqual({ version: 4, status: 'active' });
  });

  it('shows version conflicts and reloads the latest resource list', async () => {
    const calls = await setup({ writeError: problem(409, 'VERSION_CONFLICT') });
    await screen.findByText(room.name);
    fireEvent.click(within(row(room.name)).getByRole('button', { name: 'Sửa' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Tên tài nguyên' }), {
      target: { value: 'Phòng VIP mới' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Cài đặt vừa được người khác sửa. Hãy tải lại.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => expect(resourceGets(calls)).toHaveLength(2));
  });

  it('disables adding at 100 active resources', async () => {
    const items = Array.from({ length: 100 }, (_, index) => ({
      ...room,
      id: uid(index + 100),
      name: `Phòng ${index}`,
    }));
    await setup({ items });
    const button = await screen.findByRole('button', { name: 'Thêm tài nguyên' });
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(await screen.findByText('Đã đủ 100 tài nguyên')).toBeTruthy();
  });

  it('limits a branch manager resource request to their assigned branch', async () => {
    const calls = await setup({ me: manager });
    await screen.findByText(room.name);
    expect(resourceGets(calls)).toHaveLength(1);
    expect(resourceGets(calls)[0]!.path).toBe(`/branches/${uid(2)}/resources`);
    expect(
      calls
        .filter((call) => call.path.startsWith('/branches/'))
        .every((call) => call.path.startsWith(`/branches/${uid(2)}/`)),
    ).toBe(true);
  });

  it('does not request resources when the user has no booking permission', async () => {
    const calls = await setup({ me: noBookingAccess });
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(resourceGets(calls)).toHaveLength(0);
  });

  it('shows the empty state when a branch has no resources', async () => {
    await setup({ items: [] });
    expect(
      await screen.findByText(
        'Cơ sở chưa có phòng/giường/máy. Dịch vụ cần tài nguyên sẽ không có khung giờ.',
      ),
    ).toBeTruthy();
  });
});
