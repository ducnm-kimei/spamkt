// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import type { components } from '../lib/api/schema';
import { resourcesKey } from '../lib/booking/resources';
import {
  json,
  managerMe,
  mockApi,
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
const resource = (
  n: number,
  kind: Resource['kind'],
  status: Resource['status'] = 'active',
): Resource => ({
  id: uid(n),
  branchId: uid(2),
  name: `${{ room: 'Phòng', bed: 'Giường', machine: 'Máy' }[kind]} ${n}`,
  kind,
  capacity: 1,
  status,
  version: 1,
});
const room = resource(40, 'room');
const bed = resource(41, 'bed');

function setup({
  items = [room, bed],
  afterSave,
  writeError,
}: {
  items?: Resource[];
  afterSave?: Resource[];
  writeError?: Response;
} = {}) {
  let current = items;
  const calls = mockApi((call: Call) => {
    if (call.path === '/me')
      return json({
        ...managerMe,
        permissions: {
          'booking.settings': { all: false, branchIds: [uid(2)], assigned: false, own: false },
        },
      });
    if (call.path === '/tenant')
      return json({
        id: uid(70),
        name: 'Spa Hoa Mai',
        slug: 'hoamai',
        logoUrl: null,
        defaultHostname: 'hoamai.spa.localhost',
        settings: { loginOtp: 'off', brandColor: 'teal' },
      });
    if (call.method === 'GET' && call.path.endsWith('/services')) return json({ items: [] });
    if (call.method === 'GET' && call.path.endsWith('/staff-skills')) return json({ items: [] });
    if (call.method === 'GET' && call.path.endsWith('/booking-settings'))
      return json({
        branchId: uid(2),
        version: 0,
        minLeadMinutes: 60,
        maxAdvanceDays: 14,
        slotStepMinutes: 15,
        useShifts: false,
        openingHours: [],
        closures: [],
      } satisfies components['schemas']['BranchBookingSettingsDto']);
    if (call.method === 'GET' && call.path === `/branches/${uid(2)}/resources`)
      return json({ items: current });
    if (call.method === 'POST' && call.path === `/branches/${uid(2)}/resources/bulk`) {
      if (writeError) return writeError.clone();
      current = afterSave ?? current;
      return json({ items: current.filter((item) => item.status === 'active') });
    }
    return undefined;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderScreen(<BookingSettingsPage />, client);
  return {
    calls,
    async refresh(next: Resource[]) {
      current = next;
      await act(async () => {
        await client.invalidateQueries({ queryKey: resourcesKey(uid(2)) });
      });
    },
  };
}

const resourceGets = (calls: Call[]) =>
  calls.filter((call) => call.method === 'GET' && call.path.endsWith('/resources'));
const bulkWrites = (calls: Call[]) =>
  calls.filter((call) => call.method === 'POST' && call.path.endsWith('/resources/bulk'));
const field = (name: string) => screen.getByRole<HTMLInputElement>('spinbutton', { name });
const change = (name: string, value: string) =>
  fireEvent.change(field(name), { target: { value } });
const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Lưu số lượng' });
const loaded = () => screen.findByRole('spinbutton', { name: 'Phòng' });

describe('booking resource counts', () => {
  it('counts only active resources of each kind and starts with saving disabled', async () => {
    setup({
      items: [
        room,
        resource(42, 'room'),
        bed,
        resource(43, 'machine'),
        resource(44, 'room', 'archived'),
        resource(45, 'bed', 'archived'),
        resource(46, 'machine', 'archived'),
      ],
    });
    await loaded();
    expect(screen.getByRole('heading', { name: 'Chỗ làm việc', level: 2 })).toBeTruthy();
    expect(field('Phòng').value).toBe('2');
    expect(field('Giường').value).toBe('1');
    expect(field('Máy').value).toBe('1');
    expect(screen.getByText('Tổng 4/100')).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
    for (const name of ['Phòng', 'Giường', 'Máy']) {
      expect(field(name).getAttribute('min')).toBe('0');
      expect(field(name).getAttribute('max')).toBe('100');
      expect(field(name).getAttribute('inputmode')).toBe('numeric');
    }
  });

  it('posts only changed kinds, refetches resources and resets the saved draft', async () => {
    const afterSave = [
      room,
      bed,
      resource(42, 'room'),
      resource(43, 'room'),
      resource(44, 'room'),
      resource(45, 'room'),
      resource(46, 'machine'),
      resource(47, 'machine'),
    ];
    const { calls } = setup({ afterSave });
    await loaded();
    change('Phòng', '5');
    change('Máy', '2');
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(saveButton());
    expect(await screen.findByText('Đã lưu số lượng.')).toBeTruthy();
    expect(bulkWrites(calls)).toHaveLength(1);
    expect(bulkWrites(calls)[0]!.body).toEqual({ counts: { room: 5, machine: 2 } });
    expect(bulkWrites(calls)[0]!.path).toBe(`/branches/${uid(2)}/resources/bulk`);
    expect(resourceGets(calls)).toHaveLength(2);
    expect(field('Phòng').value).toBe('5');
    expect(field('Giường').value).toBe('1');
    expect(field('Máy').value).toBe('2');
    expect(screen.getByText('Tổng 8/100')).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
    fireEvent.click(screen.getByText('Chi tiết từng chỗ (nâng cao)'));
    expect(await screen.findByText('Máy 47')).toBeTruthy();
  });

  it('syncs untouched counts on refetch while preserving edits', async () => {
    const { calls, refresh } = setup();
    await loaded();
    await refresh([room, bed, resource(42, 'room')]);
    await waitFor(() => expect(field('Phòng').value).toBe('2'));
    change('Phòng', '5');
    await refresh([room, bed, resource(42, 'room'), resource(43, 'bed')]);
    await waitFor(() => expect(field('Giường').value).toBe('2'));
    expect(field('Phòng').value).toBe('5');
    fireEvent.click(saveButton());
    await screen.findByText('Đã lưu số lượng.');
    expect(bulkWrites(calls)[0]!.body).toEqual({ counts: { room: 5 } });
  });

  it('asks before decreasing counts and cancellation sends no request', async () => {
    const { calls } = setup();
    await loaded();
    change('Phòng', '0');
    fireEvent.click(saveButton());
    const dialog = await screen.findByRole('dialog', { name: 'Giảm số chỗ làm việc?' });
    expect(
      within(dialog).getByText('Các chỗ dư sẽ được lưu trữ, chỗ đang có lịch được giữ lại'),
    ).toBeTruthy();
    expect(bulkWrites(calls)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    await waitFor(() => expect(dialog.hasAttribute('open')).toBe(false));
    expect(bulkWrites(calls)).toHaveLength(0);
    expect(field('Phòng').value).toBe('0');
  });

  it('saves a decrease only after confirmation, including a simultaneous increase', async () => {
    const { calls } = setup({ afterSave: [bed, resource(43, 'machine')] });
    await loaded();
    change('Phòng', '0');
    change('Máy', '1');
    fireEvent.click(saveButton());
    const dialog = await screen.findByRole('dialog', { name: 'Giảm số chỗ làm việc?' });
    expect(bulkWrites(calls)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu số lượng' }));
    await screen.findByText('Đã lưu số lượng.');
    expect(bulkWrites(calls)).toHaveLength(1);
    expect(bulkWrites(calls)[0]!.body).toEqual({ counts: { room: 0, machine: 1 } });
    expect(field('Phòng').value).toBe('0');
    expect(saveButton().disabled).toBe(true);
  });

  it.each([
    ['total over 100', '100', '1'],
    ['empty input', '', '0'],
    ['negative count', '-1', '0'],
    ['fractional count', '1.5', '0'],
    ['a kind over 100', '101', '0'],
  ])('disables saving and never submits %s', async (_name, rooms, beds) => {
    const { calls } = setup({ items: [] });
    await loaded();
    change('Phòng', rooms);
    change('Giường', beds);
    expect(saveButton().disabled).toBe(true);
    expect(field('Phòng').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toContain(
      'Nhập số nguyên từ 0 đến 100, tổng không quá 100.',
    );
    fireEvent.click(saveButton());
    fireEvent.submit(field('Phòng').closest('form')!);
    expect(bulkWrites(calls)).toHaveLength(0);
  });

  it.each([
    [409, 'RESOURCE_LIMIT_REACHED', 'Đã đạt số lượng tối đa.'],
    [409, 'RESOURCE_IN_USE', 'Còn lịch tương lai hoặc giữ chỗ đang dùng tài nguyên này.'],
    [403, 'FORBIDDEN', 'Bạn không có quyền sửa mục này.'],
  ])('announces %s %s and keeps the unsaved counts', async (status, code, message) => {
    const { calls } = setup({ writeError: problem(status, code) });
    await loaded();
    change('Phòng', '0');
    fireEvent.click(saveButton());
    const dialog = await screen.findByRole('dialog', { name: 'Giảm số chỗ làm việc?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu số lượng' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(message));
    expect(bulkWrites(calls)).toHaveLength(1);
    expect(field('Phòng').value).toBe('0');
    expect(screen.queryByText('Đã lưu số lượng.')).toBeNull();
  });

  it('keeps advanced resources collapsed until opened for adding or editing', async () => {
    setup();
    await loaded();
    const summary = screen.getByText('Chi tiết từng chỗ (nâng cao)');
    const details = summary.closest('details')!;
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    fireEvent.click(within(details).getByRole('button', { name: 'Thêm tài nguyên' }));
    const addDialog = await screen.findByRole('dialog', { name: 'Thêm tài nguyên' });
    fireEvent.click(within(addDialog).getByRole('button', { name: 'Hủy' }));
    await waitFor(() => expect(addDialog.isConnected).toBe(false));
    const row = within(details).getByText(room.name).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Sửa' }));
    const editDialog = await screen.findByRole('dialog', { name: 'Sửa' });
    expect(
      within(editDialog).getByRole<HTMLInputElement>('textbox', { name: 'Tên tài nguyên' }).value,
    ).toBe(room.name);
  });
});
