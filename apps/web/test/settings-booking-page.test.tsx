// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import { ME_QUERY_KEY } from '../lib/auth/use-me';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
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

const NONE = { all: false, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'booking.settings': { ...NONE, all: true } },
};
const manager = {
  ...managerMe,
  permissions: { 'booking.settings': { ...NONE, branchIds: [uid(2)] } },
};
function routes(me: unknown) {
  return (call: Call) => {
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
    return undefined;
  };
}

describe('booking settings shell', () => {
  it('shows the current booking tab and lets an owner select either branch', async () => {
    mockApi(routes(owner));
    renderScreen(<BookingSettingsPage />);
    const nav = await screen.findByRole('navigation', { name: 'Mục cài đặt' });
    const tab = within(nav).getByRole('link', { name: 'Đặt lịch' });
    expect(tab.getAttribute('href')).toBe('/cai-dat/dat-lich');
    expect(tab.getAttribute('aria-current')).toBe('page');
    const select = screen.getByRole('combobox', { name: 'Cơ sở đang cấu hình' });
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Cơ sở Q1', 'Cơ sở Q3']);
    expect((select as HTMLSelectElement).value).toBe(uid(2));
    fireEvent.change(select, { target: { value: uid(3) } });
    expect((select as HTMLSelectElement).value).toBe(uid(3));
    expect(screen.getByRole('region', { name: 'Đặt lịch trực tuyến' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Đặt lịch trực tuyến' })).toBeTruthy();
    expect(
      screen.getByText('Dịch vụ, phòng, giờ mở cửa, kỹ năng và tin tự động cho lịch hẹn.'),
    ).toBeTruthy();
  });

  it('shows only the covered branch to a manager', async () => {
    mockApi(routes(manager));
    renderScreen(<BookingSettingsPage />);
    const select = await screen.findByRole('combobox', { name: 'Cơ sở đang cấu hình' });
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.getAttribute('value')),
    ).toEqual([uid(2)]);
  });

  it('keeps a user without booking.settings outside the settings frame', async () => {
    const calls = mockApi(routes(ownerMe));
    renderScreen(<BookingSettingsPage />);
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(screen.getByText('403')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Mục cài đặt' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Đặt lịch' })).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(calls.some((call) => call.path === '/tenant')).toBe(false);
  });

  it('shows the no-branch notice for an explicitly empty branch scope', async () => {
    mockApi(routes({ ...manager, permissions: { 'booking.settings': NONE } }));
    renderScreen(<BookingSettingsPage />);
    expect(
      await screen.findByText('Bạn chưa được giao cơ sở nào để cấu hình đặt lịch.'),
    ).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Đặt lịch' })).toBeNull();
  });

  it('falls back to the first covered branch when the selection loses coverage', async () => {
    mockApi(routes(owner));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<BookingSettingsPage />, client);
    const select = await screen.findByRole('combobox', { name: 'Cơ sở đang cấu hình' });
    fireEvent.change(select, { target: { value: uid(3) } });
    await act(async () => {
      client.setQueryData(ME_QUERY_KEY, {
        ...owner,
        permissions: { 'booking.settings': { ...NONE, branchIds: [uid(2)] } },
      });
    });
    const updatedSelect = await screen.findByRole<HTMLSelectElement>('combobox', {
      name: 'Cơ sở đang cấu hình',
    });
    await waitFor(() => {
      expect(updatedSelect.value).toBe(uid(2));
      expect(within(updatedSelect).getAllByRole('option')).toHaveLength(1);
    });
  });
});
