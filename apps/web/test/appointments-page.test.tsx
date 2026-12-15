// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
    data?: { items: import('../lib/appointments/model').Appointment[]; truncated: boolean };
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
  AppointmentSheet: ({
    onClose,
    onEdit,
  }: {
    onClose: () => void;
    onEdit?: (appointment: { id: string }) => void;
  }) => (
    <>
      <button onClick={onClose}>Close sheet</button>
      {onEdit ? <button onClick={() => onEdit({ id: 'appointment-id' })}>Sửa lịch</button> : null}
    </>
  ),
}));
vi.mock('../components/appointments/appointment-form', () => ({
  AppointmentForm: ({
    appointment,
    onClose,
  }: {
    appointment?: { id: string };
    onClose: () => void;
  }) => (
    <div role="dialog" aria-label={appointment ? `Edit ${appointment.id}` : 'Create appointment'}>
      <button onClick={onClose}>Close form</button>
    </div>
  ),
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
  it('removes only id when closing the sheet', () => {
    show(makeMe('owner'));
    fireEvent.click(screen.getByRole('button', { name: 'Close sheet' }));
    expect(mocks.replace).toHaveBeenCalledWith('/lich-hen?tab=cho-duyet&date=2026-11-15', {
      scroll: false,
    });
  });

  it('keeps tab and date on appointment cards and warns when the week is truncated', () => {
    mocks.search = 'tab=cho-duyet&date=2026-11-15';
    mocks.query.data = {
      truncated: true,
      items: [
        {
          id: 'a',
          branchId: 'b',
          serviceId: 's',
          serviceName: 'Peel da',
          status: 'pending',
          version: 1,
          customer: { id: null, name: 'Khách' },
          performerUserId: null,
          performerName: null,
          startsAt: '2026-11-15T07:30:00Z',
          endsAt: '2026-11-15T08:15:00Z',
          blockedUntil: '2026-11-15T08:30:00Z',
          customerNotNotified: false,
          contactPhoneE164: null,
          customerNote: null,
          internalNote: null,
          resourceId: null,
          contactName: null,
        },
      ],
    };
    const view = show(makeMe('owner'));
    expect(screen.getByRole('link').getAttribute('href')).toBe(
      '/lich-hen?tab=cho-duyet&date=2026-11-15&id=a',
    );
    view.unmount();
    mocks.search = 'tab=tuan&date=2026-11-15';
    show(makeMe('owner'));
    expect(
      screen.getByText('Tuần này có hơn 500 lịch, chỉ hiển thị một phần, hãy chọn xem theo ngày'),
    ).toBeTruthy();
  });
  describe('overlap badge on the day view', () => {
    const base = {
      branchId: 'b',
      serviceId: 's',
      serviceName: 'Peel da',
      status: 'confirmed' as const,
      version: 1,
      customer: { id: null, name: 'Khách' },
      performerUserId: 'p1',
      performerName: 'Lan',
      customerNotNotified: false,
      contactPhoneE164: null,
      customerNote: null,
      internalNote: null,
      resourceId: null,
      contactName: null,
    };
    const item = (id: string, start: string, end: string, performerUserId = 'p1') => ({
      ...base,
      id,
      performerUserId,
      startsAt: `2026-11-15T${start}:00Z`,
      endsAt: `2026-11-15T${end}:00Z`,
      blockedUntil: `2026-11-15T${end}:00Z`,
    });

    it('badges both overlapping cards of one performer (desktop column and mobile list)', () => {
      mocks.search = 'tab=ngay&date=2026-11-15';
      mocks.query.data = {
        truncated: false,
        items: [item('a', '02:00', '03:00'), item('b', '02:30', '03:30')],
      };
      show(makeMe('owner'));
      // Each card renders in the performer column and in the mobile list, so two cards give four.
      expect(screen.getAllByText('Đặt trùng')).toHaveLength(4);
    });

    it('shows no badge when the cards do not overlap', () => {
      mocks.search = 'tab=ngay&date=2026-11-15';
      mocks.query.data = {
        truncated: false,
        items: [
          item('a', '02:00', '03:00'),
          item('b', '03:00', '04:00'),
          item('c', '02:30', '03:30', 'p2'),
        ],
      };
      show(makeMe('owner'));
      expect(screen.queryByText('Đặt trùng')).toBeNull();
    });
  });

  it.each(['owner', 'manager'] as const)('%s can see pending and create controls', (role) => {
    show(makeMe(role));
    expect(screen.getByRole('tab', { name: 'Chờ duyệt (2)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Tạo lịch hẹn' }));
    expect(screen.getByRole('dialog', { name: 'Create appointment' })).toBeTruthy();
  });

  it('opens edit with the sheet detail and returns to the sheet on close', () => {
    show(makeMe('owner'));
    fireEvent.click(screen.getByRole('button', { name: 'Sửa lịch' }));
    expect(screen.getByRole('dialog', { name: 'Edit appointment-id' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close form' }));
    expect(screen.getByRole('button', { name: 'Close sheet' })).toBeTruthy();
    expect(mocks.replace).not.toHaveBeenCalled();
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
