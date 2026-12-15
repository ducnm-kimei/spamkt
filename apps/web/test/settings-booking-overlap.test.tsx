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
  window.history.replaceState(null, '', '/');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const all = { all: true, branchIds: [], assigned: false, own: false };
const owner = { ...ownerMe, permissions: { ...ownerMe.permissions, 'booking.settings': all } };
const manager = {
  ...managerMe,
  permissions: { 'booking.settings': { ...all, all: false, branchIds: [uid(2)] } },
};
const label = 'Cho phép nhân viên đặt trùng lịch';
const dialogTitle = 'Bật đặt trùng lịch?';
type Booking = components['schemas']['BookingSettingsDto'];
const template = { text: 'Tin mặc định', isDefault: true };
const defaults: Booking = {
  publicEnabled: false,
  consentTextVersion: 'v3',
  overlapPolicy: 'block',
  startMode: 'step',
  reminders: { reminder_24h: true, reminder_2h: true },
  messageTemplates: {
    received: template,
    confirmed: template,
    proposed: template,
    rejected: template,
    reminder_24h: template,
    reminder_2h: template,
  },
};
function setup({
  me = owner as typeof owner | typeof manager,
  data = defaults,
  onRequest,
}: {
  me?: typeof owner | typeof manager;
  data?: Booking;
  onRequest?: (call: Call) => Response | Promise<Response> | undefined;
} = {}) {
  let current = structuredClone(data);
  const calls = mockApi((call) => {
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
    if (call.path === '/tenant/booking') {
      const response = onRequest?.(call);
      if (response) return response;
      if (call.method === 'PATCH') current = { ...current, ...call.body } as Booking;
      return json(current);
    }
    if (call.path.endsWith('/booking-settings/checklist'))
      return json({ branchId: call.path.split('/')[2], items: [] });
    if (/\/booking-settings$/.test(call.path))
      return json({
        branchId: uid(2),
        version: 0,
        minLeadMinutes: 60,
        maxAdvanceDays: 14,
        slotStepMinutes: 15,
        openingHours: [],
        closures: [],
      });
    if (call.path === '/services' || /\/(services|resources|staff-skills)$/.test(call.path))
      return json({ items: [] });
    return undefined;
  });
  renderScreen(<BookingSettingsPage />);
  return calls;
}
const patches = (calls: Call[]) => calls.filter((c) => c.method === 'PATCH');
const checkbox = async () => {
  const control = await screen.findByRole<HTMLInputElement>('checkbox', { name: label });
  await waitFor(() => expect(control.disabled).toBe(false));
  return control;
};

describe('overlap policy card', () => {
  it('shows the policy unchecked with the public-link hint and no warning', async () => {
    setup();
    expect((await checkbox()).checked).toBe(false);
    expect(screen.getByRole('heading', { name: 'Đặt trùng lịch', level: 2 })).toBeTruthy();
    expect(screen.getByText('Khách đặt qua link công khai luôn bị chống trùng.')).toBeTruthy();
    expect(screen.queryByText(/mỗi lần đều có nhật ký/)).toBeNull();
  });

  it('asks for confirmation before enabling and writes nothing until confirmed', async () => {
    const calls = setup();
    fireEvent.click(await checkbox());
    const dialog = await screen.findByRole('dialog', { name: dialogTitle });
    expect(within(dialog).getByText(/mỗi lần đều có nhật ký/)).toBeTruthy();
    expect(patches(calls)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patches(calls)).toHaveLength(0);
    expect((await checkbox()).checked).toBe(false);
  });

  it('enables staff_override with one PATCH after confirming', async () => {
    const calls = setup();
    fireEvent.click(await checkbox());
    const dialog = await screen.findByRole('dialog', { name: dialogTitle });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bật' }));
    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]?.body).toEqual({ overlapPolicy: 'staff_override' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(async () => expect((await checkbox()).checked).toBe(true));
    expect(screen.getByText(/mỗi lần đều có nhật ký/)).toBeTruthy();
  });

  it('turns the policy off straight away without a dialog', async () => {
    const calls = setup({ data: { ...defaults, overlapPolicy: 'staff_override' } });
    const control = await checkbox();
    expect(control.checked).toBe(true);
    fireEvent.click(control);
    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]?.body).toEqual({ overlapPolicy: 'block' });
    expect(screen.queryByRole('dialog', { name: dialogTitle })).toBeNull();
    await waitFor(async () => expect((await checkbox()).checked).toBe(false));
  });

  it('does not mount the card or call the tenant endpoint for a branch manager', async () => {
    const calls = setup({ me: manager });
    await screen.findByRole('heading', { name: 'Giờ mở cửa' });
    expect(screen.queryByRole('checkbox', { name: label })).toBeNull();
    expect(calls.filter((c) => c.path === '/tenant/booking')).toHaveLength(0);
  });

  it('reports a forbidden write and stays unchecked', async () => {
    const calls = setup({
      onRequest: (call) =>
        call.method === 'PATCH' ? problem(403, 'PERMISSION_DENIED') : undefined,
    });
    fireEvent.click(await checkbox());
    const dialog = await screen.findByRole('dialog', { name: dialogTitle });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bật' }));
    expect(await screen.findByText('Bạn không có quyền sửa mục này.')).toBeTruthy();
    expect(patches(calls)).toHaveLength(1);
    expect((await checkbox()).checked).toBe(false);
  });

  it('shows a loading state while the settings load', async () => {
    setup({
      onRequest: (call) => (call.method === 'GET' ? new Promise<Response>(() => {}) : undefined),
    });
    expect(
      await screen.findByRole('status', { name: 'Đang tải cài đặt đặt trùng lịch' }),
    ).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: label })).toBeNull();
  });

  it('offers a retry when the settings fail to load', async () => {
    let failed = false;
    setup({
      onRequest: (call) => {
        if (call.method !== 'GET' || failed) return undefined;
        failed = true;
        return problem(500, 'INTERNAL_ERROR');
      },
    });
    const card = (await screen.findByRole('heading', { name: 'Đặt trùng lịch', level: 2 })).closest(
      '[data-slot="card"]',
    ) as HTMLElement;
    expect(await within(card).findByText('Có lỗi xảy ra. Hãy thử lại.')).toBeTruthy();
    fireEvent.click(await within(card).findByRole('button', { name: 'Thử lại' }));
    expect(await checkbox()).toBeTruthy();
  });
});
