// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntlProvider } from 'use-intl';
import { AppointmentsPage } from '../components/appointments/appointments-page';
import type { Me } from '../lib/auth/use-me';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

const mocks = vi.hoisted(() => ({
  query: {
    isPending: false,
    isError: false,
    data: { items: [], truncated: false },
    refetch: vi.fn(),
  } as {
    isPending: boolean;
    isError: boolean;
    data?: { items: never[]; truncated: boolean };
    refetch: () => void;
  },
  search: 'tab=cho-duyet&date=2026-11-15&id=appointment-id',
  replace: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock('../lib/appointments/queries', () => ({
  useAppointments: () => mocks.query,
  usePendingAppointments: () => mocks.query,
  usePendingAppointmentCount: () => ({ data: { count: 2 } }),
  useAppointmentsRealtime: vi.fn(),
}));
vi.mock('../components/appointments/appointment-sheet', () => ({
  AppointmentSheet: () => null,
}));

const scope = (value: 'all' | 'branch' | 'assigned' | 'own') => ({
  all: value === 'all',
  branchIds: value === 'branch' ? ['branch-a'] : [],
  assigned: value === 'assigned',
  own: value === 'own',
});
const makeMe = (role: 'owner' | 'manager' | 'sale' | 'technician' | 'viewer'): Me => ({
  user: { id: 'user-a', fullName: 'Lan', email: null, phoneMasked: null },
  isOwner: role === 'owner',
  memberships: [],
  branches: [],
  permissions: {
    ...(role === 'owner' || role === 'manager' || role === 'sale'
      ? {
          'appointment.create': scope(
            role === 'owner' ? 'all' : role === 'manager' ? 'branch' : 'assigned',
          ),
        }
      : {}),
    'appointment.view': scope(
      role === 'owner'
        ? 'all'
        : role === 'manager'
          ? 'branch'
          : role === 'sale'
            ? 'assigned'
            : 'own',
    ),
    ...(role === 'owner' || role === 'manager'
      ? { 'appointment.approve': scope(role === 'owner' ? 'all' : 'branch') }
      : {}),
  },
});
const show = (me: Me) =>
  render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <AppointmentsPage me={me} />
    </IntlProvider>,
  );

afterEach(() => {
  cleanup();
  mocks.query = {
    isPending: false,
    isError: false,
    data: { items: [], truncated: false },
    refetch: vi.fn(),
  };
  mocks.search = 'tab=cho-duyet&date=2026-11-15&id=appointment-id';
  mocks.replace.mockClear();
});

describe('appointments page shell', () => {
  it.each(['owner', 'manager'] as const)('%s can see pending and create controls', (role) => {
    show(makeMe(role));
    expect(screen.getByRole('tab', { name: 'Chờ duyệt (2)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tạo lịch hẹn' }).hasAttribute('disabled')).toBe(
      true,
    );
  });

  it('shows create but not pending to Sale', () => {
    show(makeMe('sale'));
    expect(screen.getByRole('button', { name: 'Tạo lịch hẹn' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: /Chờ duyệt/ })).toBeNull();
    expect(screen.getByRole('tabpanel').getAttribute('aria-label')).toBe('Theo ngày');
  });

  it.each(['technician', 'viewer'] as const)('%s sees neither create nor pending', (role) => {
    show(makeMe(role));
    expect(screen.queryByRole('button', { name: 'Tạo lịch hẹn' })).toBeNull();
    expect(screen.queryByRole('tab', { name: /Chờ duyệt/ })).toBeNull();
  });

  it('shows loading and preserves the selected tab and date on an error', () => {
    mocks.query = { isPending: false, isError: true, data: undefined, refetch: vi.fn() };
    show(makeMe('owner'));
    expect(screen.getByRole('tab', { name: 'Chờ duyệt (2)' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(screen.getByText('Không tải được lịch hẹn.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect((screen.getAllByLabelText('Ngày xem lịch')[0] as HTMLInputElement).value).toBe(
      '2026-11-15',
    );
  });
});
