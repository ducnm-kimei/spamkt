// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntlProvider } from 'use-intl';
import { AppointmentsPage } from '../components/appointments/appointments-page';
import type { Appointment } from '../lib/appointments/model';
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
const makeAppt = (over: Partial<Appointment> = {}): Appointment => ({
  id: 'a1',
  branchId: 'b',
  serviceId: 's',
  serviceName: 'Chăm sóc da',
  status: 'confirmed',
  version: 1,
  customer: { id: null, name: 'Khách' },
  performerUserId: null,
  performerName: null,
  startsAt: '2026-11-16T02:00:00Z',
  endsAt: '2026-11-16T03:00:00Z',
  blockedUntil: '2026-11-16T03:15:00Z',
  source: 'staff',
  customerNotNotified: false,
  contactPhoneE164: null,
  customerNote: null,
  internalNote: null,
  resourceId: null,
  contactName: null,
  ...over,
});
const weekQuery = (items: Appointment[]) => {
  mocks.search = 'tab=tuan&date=2026-11-16';
  mocks.query.data = { items, truncated: false };
};
const desktopTable = () => within(screen.getByRole('table', { name: 'Lịch hẹn theo tuần' }));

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
          source: 'staff',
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
      source: 'staff' as const,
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

  describe('walk-in button', () => {
    const walkIn = () => screen.queryByRole('button', { name: 'Khách đến, dùng dịch vụ' });
    const withBranch = (role: 'owner' | 'sale'): Me => {
      const me = makeMe(role);
      return {
        ...me,
        branches: [{ id: 'branch-a', name: 'Cơ sở Q1' }],
        permissions: {
          ...me.permissions,
          'customer.view': scope(role === 'owner' ? 'all' : 'assigned'),
        },
      };
    };

    it('is on the day view only', () => {
      mocks.search = 'tab=ngay&date=2026-11-15';
      const view = show(withBranch('owner'));
      expect(walkIn()).toBeTruthy();
      view.unmount();
      mocks.search = 'tab=tuan&date=2026-11-15';
      show(withBranch('owner'));
      expect(walkIn()).toBeNull();
      expect(screen.getByRole('button', { name: 'Tạo lịch hẹn' })).toBeTruthy();
    });

    it('is never shown to Sale, who cannot approve', () => {
      mocks.search = 'tab=ngay&date=2026-11-15';
      show(withBranch('sale'));
      expect(screen.getByRole('button', { name: 'Tạo lịch hẹn' })).toBeTruthy();
      expect(walkIn()).toBeNull();
    });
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

describe('appointments week view', () => {
  it('renders one row per performer sorted by name with the unassigned row last', () => {
    weekQuery([
      makeAppt({
        id: 'b',
        performerUserId: 'u2',
        performerName: 'Bình Trần',
        startsAt: '2026-11-18T02:00:00Z',
        endsAt: '2026-11-18T03:00:00Z',
      }),
      makeAppt({ id: 'u', startsAt: '2026-11-19T02:00:00Z', endsAt: '2026-11-19T03:00:00Z' }),
      makeAppt({
        id: 'an',
        performerUserId: 'u1',
        performerName: 'An Nguyễn',
        startsAt: '2026-11-17T02:00:00Z',
        endsAt: '2026-11-17T03:00:00Z',
      }),
    ]);
    show(makeMe('owner'));
    const table = desktopTable();
    expect(table.getAllByRole('rowheader').map((cell) => cell.textContent)).toEqual([
      'An Nguyễn',
      'Bình Trần',
      'Chưa gán',
    ]);
    expect(table.getAllByRole('columnheader')).toHaveLength(8);
  });

  it('shows a single performer row for the own scope', () => {
    weekQuery([
      makeAppt({
        id: 'an',
        performerUserId: 'u1',
        performerName: 'An Nguyễn',
        startsAt: '2026-11-17T02:00:00Z',
        endsAt: '2026-11-17T03:00:00Z',
      }),
    ]);
    show(makeMe('technician'));
    expect(desktopTable().getAllByRole('rowheader')).toHaveLength(1);
  });

  it('caps a cell at three links and switches to the day from the overflow button', () => {
    weekQuery(
      [1, 2, 3, 4].map((hour) =>
        makeAppt({
          id: `a${hour}`,
          performerUserId: 'u1',
          performerName: 'An Nguyễn',
          startsAt: `2026-11-17T0${hour}:00:00Z`,
          endsAt: `2026-11-17T0${hour + 1}:00:00Z`,
        }),
      ),
    );
    show(makeMe('owner'));
    const table = desktopTable();
    expect(table.getAllByRole('link')).toHaveLength(3);
    const more = table.getByRole('button', { name: /Xem tất cả 4 lịch ngày/ });
    expect(more.textContent).toBe('+1 lịch');
    fireEvent.click(more);
    const url = mocks.replace.mock.calls[0]?.[0] as string;
    expect(url).toContain('tab=ngay');
    expect(url).toContain('date=2026-11-17');
  });

  it('switches to the day when clicking a day header', () => {
    weekQuery([makeAppt()]);
    show(makeMe('owner'));
    fireEvent.click(desktopTable().getByRole('button', { name: /Xem ngày.*18\/11/ }));
    const url = mocks.replace.mock.calls[0]?.[0] as string;
    expect(url).toContain('tab=ngay');
    expect(url).toContain('date=2026-11-18');
  });

  it('links each appointment to its detail while keeping tab and date', () => {
    weekQuery([makeAppt({ id: 'a1' })]);
    show(makeMe('owner'));
    expect(desktopTable().getByRole('link').getAttribute('href')).toBe(
      '/lich-hen?tab=tuan&date=2026-11-16&id=a1',
    );
  });

  it('renders the mobile day picker with the selected day agenda sorted by time', () => {
    weekQuery([
      makeAppt({
        id: 'late',
        customer: { id: null, name: 'Khách Muộn' },
        startsAt: '2026-11-16T03:00:00Z',
        endsAt: '2026-11-16T04:00:00Z',
      }),
      makeAppt({
        id: 'early',
        customer: { id: null, name: 'Khách Sớm' },
        startsAt: '2026-11-16T01:00:00Z',
        endsAt: '2026-11-16T02:00:00Z',
      }),
    ]);
    show(makeMe('owner'));
    const picker = screen.getByRole('group', { name: 'Chọn ngày trong tuần' });
    expect(within(picker).getAllByRole('button')).toHaveLength(7);
    expect(
      within(picker).getByRole('button', { pressed: true }).getAttribute('aria-label'),
    ).toMatch(/16\/11/);
    const region = screen.getByRole('region', { name: /16\/11/ });
    const cards = within(region).getAllByRole('link');
    expect(cards).toHaveLength(2);
    expect(cards[0]?.textContent).toContain('Khách Sớm');
    expect(cards[1]?.textContent).toContain('Khách Muộn');
  });

  it('shows the empty day message after picking a day without appointments', () => {
    weekQuery([makeAppt({ customer: { id: null, name: 'Khách Mười Sáu' } })]);
    show(makeMe('owner'));
    const picker = screen.getByRole('group', { name: 'Chọn ngày trong tuần' });
    fireEvent.click(within(picker).getByRole('button', { name: /18\/11/ }));
    const region = screen.getByRole('region', { name: /18\/11/ });
    expect(within(region).getByText('Không có lịch nào trong ngày này.')).toBeTruthy();
    expect(screen.queryByRole('region', { name: /16\/11/ })).toBeNull();
  });

  it('shows the appointment count on day picker chips', () => {
    weekQuery([
      makeAppt({ id: 'one' }),
      makeAppt({
        id: 'two',
        startsAt: '2026-11-16T04:00:00Z',
        endsAt: '2026-11-16T05:00:00Z',
      }),
    ]);
    show(makeMe('owner'));
    const picker = screen.getByRole('group', { name: 'Chọn ngày trong tuần' });
    expect(within(picker).getByRole('button', { name: /2 lịch/ })).toBeTruthy();
  });

  it('shows the week empty state without a table or day picker when there are no items', () => {
    weekQuery([]);
    show(makeMe('owner'));
    expect(screen.getByRole('heading', { name: 'Không có lịch nào trong tuần này.' })).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Chọn ngày trong tuần' })).toBeNull();
  });
});

describe('walk-in label', () => {
  const day = (source: Appointment['source']) => {
    mocks.search = 'tab=ngay&date=2026-11-16';
    mocks.query.data = { items: [makeAppt({ source })], truncated: false };
    show(makeMe('owner'));
  };

  it('shows "Tại quầy" on a walk-in card in the day view', () => {
    day('walk_in');
    expect(screen.getAllByText('Tại quầy').length).toBeGreaterThan(0);
  });

  it('does not label a staff appointment', () => {
    day('staff');
    expect(screen.queryByText('Tại quầy')).toBeNull();
  });

  it('labels a walk-in in the desktop week cell', () => {
    weekQuery([makeAppt({ source: 'walk_in' })]);
    show(makeMe('owner'));
    // Before the name, so truncating a long name cannot clip the label.
    const link = desktopTable().getByRole('link', { name: /Tại quầy · Khách/ });
    expect(link.getAttribute('title')).toContain('Tại quầy');
  });
});
