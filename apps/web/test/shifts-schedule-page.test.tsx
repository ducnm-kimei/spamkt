// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntlProvider } from 'use-intl';
import { ToastProvider } from '../components/ui/toast';
import { SchedulePage } from '../components/shifts/schedule-page';
import type { Me } from '../lib/auth/use-me';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

const D = '2026-11-16';
const at = (time: string) => `${D}T${time}:00+07:00`;

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  sync: vi.fn(),
  replace: vi.fn(),
  search: 'date=2026-11-16',
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuthSession: () => ({ api: () => ({ GET: mocks.get, PATCH: mocks.patch }) }),
}));
vi.mock('@/lib/realtime/realtime-provider', () => ({ useRealtimeSync: mocks.sync }));

const ok = (data: unknown) => ({ data, response: new Response(null, { status: 200 }) });
const fail = (status: number) => ({ error: {}, response: new Response(null, { status }) });

const AN = { userId: 'u1', displayName: 'An Nguyễn', isDoctor: false, isPerformer: true };
const BINH = { userId: 'u2', displayName: 'Bình Trần', isDoctor: true, isPerformer: true };
const CHI = { userId: 'u4', displayName: 'Chi Sale', isDoctor: false, isPerformer: false };
const shift = (userId: string) => ({
  id: `s-${userId}`,
  branchId: 'branch-a',
  userId,
  workDate: D,
  startsAt: at('09:00'),
  endsAt: at('12:00'),
  templateId: null,
  version: 1,
});
const timeOffItem = (userId: string, status: string, reason = 'Lý do riêng tư') => ({
  id: `t-${userId}-${status}`,
  branchId: 'branch-a',
  userId,
  status,
  allDay: true,
  startsAt: at('00:00'),
  endsAt: `2026-11-17T00:00:00+07:00`,
  reason,
});
const appt = (over: Record<string, unknown> = {}) => ({
  id: 'a1',
  branchId: 'branch-a',
  serviceId: 's',
  serviceName: 'Peel da',
  status: 'confirmed',
  source: 'staff',
  version: 1,
  customer: { id: null, name: 'Khách Lan' },
  performerUserId: 'u1',
  performerName: 'An Nguyễn',
  startsAt: at('09:00'),
  endsAt: at('10:30'),
  blockedUntil: at('10:30'),
  ...over,
});

type Responses = {
  performers?: unknown[];
  shifts?: unknown[];
  timeOff?: () => unknown;
  appts?: unknown[];
  shiftsResult?: () => unknown;
};
function respond(r: Responses = {}) {
  mocks.get.mockImplementation((path: string) => {
    if (path === '/branches/{branchId}/shifts')
      return Promise.resolve(
        r.shiftsResult?.() ??
          ok({
            items: r.shifts ?? [shift('u1'), shift('u2')],
            performers: r.performers ?? [AN, BINH],
            performersTruncated: false,
          }),
      );
    if (path === '/branches/{branchId}/time-off')
      return Promise.resolve(r.timeOff?.() ?? ok({ items: [] }));
    if (path === '/appointments')
      return Promise.resolve(ok({ items: r.appts ?? [], truncated: false }));
    return Promise.reject(new Error(`unexpected ${path}`));
  });
}

const scope = { all: false, branchIds: ['branch-a'], assigned: false, own: false };
const makeMe = (withAppointments = true): Me => ({
  user: { id: 'u1', fullName: 'An', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [{ id: 'branch-a', name: 'Cơ sở A' }],
  permissions: {
    'shift.view': scope,
    ...(withAppointments ? { 'appointment.view': scope } : {}),
  },
});
const show = (me: Me = makeMe()) =>
  render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ToastProvider>
          <SchedulePage me={me} />
        </ToastProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
const gridTable = () => screen.getByRole('table', { name: 'Lịch làm việc theo giờ' });

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
});
beforeEach(() => {
  mocks.search = `date=${D}`;
  mocks.patch.mockResolvedValue(ok({ ...appt(), performerUserId: BINH.userId, version: 2 }));
  respond();
});
afterEach(() => {
  cleanup();
  mocks.get.mockReset();
  mocks.patch.mockReset();
  mocks.sync.mockReset();
  mocks.replace.mockReset();
});

describe('schedule page', () => {
  it('shows every staff member by default', async () => {
    respond({ performers: [AN, CHI], shifts: [shift(AN.userId), shift(CHI.userId)] });
    show();
    const table = await waitFor(gridTable);
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Giờ', 'An Nguyễn', 'Chi Sale']);
    expect((screen.getByRole('combobox', { name: 'Vai' }) as HTMLSelectElement).value).toBe(
      'tat-ca',
    );
  });

  it('filters staff through the URL without extra or unassigned appointments', async () => {
    mocks.search = `date=${D}&vai=nhan-vien-khac`;
    respond({
      performers: [AN, CHI],
      shifts: [shift(AN.userId), shift(CHI.userId)],
      appts: [
        appt({ performerUserId: null, performerName: null }),
        appt({ id: 'a2', performerUserId: 'u9', performerName: 'Ngoài danh sách' }),
      ],
    });
    show();
    const table = await waitFor(gridTable);
    await waitFor(() => expect(mocks.get).toHaveBeenCalledWith('/appointments', expect.anything()));
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Giờ', 'Chi Sale']);
    expect(screen.queryByText('Chưa gán')).toBeNull();
    expect(screen.queryAllByText('Khách Lan')).toHaveLength(0);
  });

  it('filters to performers by updating the URL', async () => {
    respond({ performers: [AN, CHI] });
    show();
    fireEvent.change(await screen.findByRole('combobox', { name: 'Vai' }), {
      target: { value: 'nguoi-lam' },
    });
    expect(mocks.replace).toHaveBeenCalledWith(`/lich-lam-viec?date=${D}&vai=nguoi-lam`, {
      scroll: false,
    });
  });

  it('shows only service performers for the performer URL filter', async () => {
    mocks.search = `date=${D}&vai=nguoi-lam`;
    respond({
      performers: [AN, CHI],
      appts: [
        appt(),
        appt({ id: 'a2', performerUserId: CHI.userId, performerName: CHI.displayName }),
      ],
    });
    show();
    const table = await waitFor(gridTable);
    await within(table).findByRole('link', { name: /Khách Lan/ });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Giờ', 'An Nguyễn']);
  });

  it.each(['ngay', 'tuan', 'nguoi'])(
    'keeps filters visible when the %s roster is empty after filtering',
    async (tab) => {
      mocks.search = `date=${D}&tab=${tab}&vai=nhan-vien-khac`;
      respond({ performers: [AN], shifts: [shift(AN.userId)] });
      show();
      expect(
        await screen.findByRole('heading', {
          name: 'Không có nhân viên nào thuộc vai này ở cơ sở.',
          level: 2,
        }),
      ).toBeTruthy();
      expect(screen.getByRole('combobox', { name: 'Vai' })).toBeTruthy();
      expect(screen.queryByRole('table')).toBeNull();
      if (tab === 'nguoi') {
        const select = screen.getByRole('combobox', { name: 'Nhân viên' }) as HTMLSelectElement;
        expect(select.disabled).toBe(true);
      }
    },
  );

  it('the person tab selects only staff within the role filter', async () => {
    mocks.search = `date=${D}&tab=nguoi&vai=nhan-vien-khac&user=${AN.userId}`;
    respond({ performers: [AN, CHI], shifts: [shift(AN.userId), shift(CHI.userId)] });
    show();
    const select = await screen.findByRole('combobox', { name: 'Nhân viên' });
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Chi Sale']);
    expect((select as HTMLSelectElement).value).toBe(CHI.userId);
    expect(screen.getAllByRole('heading', { name: 'Chi Sale', level: 3 })).toHaveLength(7);
    expect(screen.queryByRole('heading', { name: 'An Nguyễn', level: 3 })).toBeNull();
  });

  it('shows Sale shifts but excludes Sale from move destinations', async () => {
    respond({
      performers: [AN, CHI],
      shifts: [shift(AN.userId), shift(CHI.userId)],
      appts: [appt()],
    });
    const me = makeMe();
    show({ ...me, permissions: { ...me.permissions, 'appointment.approve': scope } });
    const table = await waitFor(gridTable);
    await within(table).findByRole('link', { name: /Khách Lan/ });
    const staffCell = table.querySelector('td[data-user-id="u4"][data-row-min="540"]');
    expect(staffCell?.textContent).toBe('Trong ca');
    fireEvent.click(within(table).getByRole('button', { name: /Dời lịch hẹn/ }));
    const dialog = await screen.findByRole('dialog');
    const select = within(dialog).getByRole('combobox', { name: 'Người thực hiện' });
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Chọn', 'An Nguyễn']);
  });

  it('refuses drops onto Sale shifts and still allows performer targets', async () => {
    respond({
      performers: [AN, BINH, CHI],
      shifts: [shift(AN.userId), shift(BINH.userId), shift(CHI.userId)],
      appts: [appt()],
    });
    const me = makeMe();
    show({ ...me, permissions: { ...me.permissions, 'appointment.approve': scope } });
    const table = await waitFor(gridTable);
    await within(table).findByRole('link', { name: /Khách Lan/ });
    const card = table.querySelector('[data-appointment-id="a1"]') as HTMLElement;
    const staffCell = table.querySelector(
      'td[data-user-id="u4"][data-row-min="540"]',
    ) as HTMLElement;
    const serviceCell = table.querySelector(
      'td[data-user-id="u2"][data-row-min="540"]',
    ) as HTMLElement;
    const dataTransfer = { setData: vi.fn(), getData: () => 'a1', effectAllowed: '' };
    expect(staffCell.textContent).toBe('Trong ca');
    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.drop(staffCell, { dataTransfer });
    expect(staffCell.getAttribute('aria-describedby')).toBeTruthy();
    expect(mocks.patch).not.toHaveBeenCalled();
    expect(card.closest('td')?.getAttribute('data-user-id')).toBe(AN.userId);
    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.drop(serviceCell, { dataTransfer });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    expect(mocks.patch).toHaveBeenCalledWith('/appointments/{id}', {
      params: { path: { id: 'a1' } },
      body: { version: 1, startsAt: `${D}T02:00:00.000Z`, performerUserId: BINH.userId },
    });
  });

  it('renders one column per roster person plus the time column', async () => {
    show();
    const table = await waitFor(gridTable);
    const headers = within(table).getAllByRole('columnheader');
    expect(headers.map((h) => h.textContent)).toEqual(['Giờ', 'An Nguyễn', 'Bình Trần']);
  });

  it('an own-scope user with a roster of one sees exactly one person column', async () => {
    respond({ performers: [AN], shifts: [shift('u1')] });
    show();
    const table = await waitFor(gridTable);
    expect(within(table).getAllByRole('columnheader')).toHaveLength(2);
    expect(screen.queryByText('Bình Trần')).toBeNull();
  });

  it('a user whose shift.view is only own still gets the grid of their branch', async () => {
    const own = { all: false, branchIds: [], assigned: false, own: true };
    respond({ performers: [AN], shifts: [shift('u1')] });
    show({ ...makeMe(), permissions: { 'shift.view': own, 'appointment.view': own } });
    const table = await waitFor(gridTable);
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Giờ', 'An Nguyễn']);
  });

  it('shows the empty state for an empty roster without crashing', async () => {
    respond({ performers: [], shifts: [] });
    show();
    expect(await screen.findByText('Chưa có ca trong ngày này.', { selector: 'h2' })).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('never calls GET /appointments without appointment.view', async () => {
    show(makeMe(false));
    await waitFor(gridTable);
    expect(mocks.get.mock.calls.map((c) => c[0])).not.toContain('/appointments');
  });

  it('keeps the grid and shows no error when time off answers 403', async () => {
    respond({ timeOff: () => fail(403) });
    show();
    await waitFor(gridTable);
    expect(screen.queryByText('Không tải được lịch làm việc.')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('labels approved and pending time off, ignores rejected and never shows the reason', async () => {
    // u3 has no shift and no time off, so its cells are the off-shift ones; u1 and u2 are off all day.
    respond({
      performers: [
        AN,
        BINH,
        { userId: 'u3', displayName: 'Cường Lê', isDoctor: false, isPerformer: true },
      ],
      timeOff: () =>
        ok({
          items: [
            timeOffItem('u1', 'approved'),
            timeOffItem('u2', 'pending'),
            timeOffItem('u2', 'rejected'),
          ],
        }),
    });
    show();
    const table = await waitFor(gridTable);
    await waitFor(() => expect(within(table).getAllByText('Nghỉ phép').length).toBeGreaterThan(0));
    expect(within(table).getAllByText('Nghỉ chờ duyệt').length).toBeGreaterThan(0);
    expect(screen.queryByText(/Lý do riêng tư/)).toBeNull();
    expect(within(table).getAllByText('Ngoài ca').length).toBeGreaterThan(0);
  });

  it('draws a confirmed appointment as a link card with status text, hides a cancelled one', async () => {
    respond({
      appts: [
        appt(),
        appt({ id: 'a2', status: 'cancelled', customer: { id: null, name: 'Khách Hủy' } }),
      ],
    });
    show();
    const table = await waitFor(gridTable);
    const link = await within(table).findByRole('link', { name: /Khách Lan/ });
    expect(link.getAttribute('href')).toBe('/lich-hen?id=a1');
    expect(within(link).getByText('Đã xác nhận')).toBeTruthy();
    expect(within(link).getByText('Peel da')).toBeTruthy();
    expect(screen.queryByText('Khách Hủy')).toBeNull();
  });

  it('adds an unassigned column only for appointments without a performer', async () => {
    respond({ appts: [appt({ performerUserId: null, performerName: null })] });
    show();
    const table = await waitFor(gridTable);
    await within(table).findByRole('link', { name: /Khách Lan/ });
    expect(within(table).getAllByRole('columnheader')[1]?.textContent).toBe('Chưa gán');
  });

  it('shows an error with retry and keeps the date', async () => {
    respond({ shiftsResult: () => fail(500) });
    show();
    expect(await screen.findByText('Không tải được lịch làm việc.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect((screen.getByLabelText('Ngày xem lịch') as HTMLInputElement).value).toBe(D);
  });

  it('refreshes on shift, time off and appointment changes', async () => {
    show();
    await waitFor(gridTable);
    expect(mocks.sync).toHaveBeenCalled();
    expect(mocks.sync.mock.calls[0]?.[0]).toEqual([
      'shift.changed',
      'time_off.changed',
      'appointment.changed',
    ]);
  });

  it('moves the date by a day on the day tab and keeps the tab in the URL', async () => {
    show();
    await waitFor(gridTable);
    fireEvent.click(screen.getByRole('button', { name: 'Kỳ sau' }));
    expect(mocks.replace).toHaveBeenCalledWith('/lich-lam-viec?date=2026-11-17', {
      scroll: false,
    });
  });

  it('the person tab lists the week of the chosen person only', async () => {
    mocks.search = `tab=nguoi&date=${D}&user=u2`;
    show();
    expect(await screen.findAllByRole('heading', { name: 'Bình Trần', level: 3 })).toHaveLength(7);
    expect(screen.queryByRole('heading', { name: 'An Nguyễn', level: 3 })).toBeNull();
  });

  it('warns with a retry when time off fails with a 500 and still draws the grid', async () => {
    respond({ timeOff: () => fail(500) });
    show();
    expect(
      await screen.findByText('Không tải được ngày nghỉ phép.', { exact: false }),
    ).toBeTruthy();
    expect(gridTable()).toBeTruthy();
    const calls = () =>
      mocks.get.mock.calls.filter((c) => c[0] === '/branches/{branchId}/time-off').length;
    const before = calls();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(calls()).toBeGreaterThan(before));
  });

  it('warns with a retry when appointments fail and still draws the grid', async () => {
    respond({ appts: undefined });
    const base = mocks.get.getMockImplementation();
    mocks.get.mockImplementation((path: string, ...rest: unknown[]) =>
      path === '/appointments' ? Promise.resolve(fail(500)) : base?.(path, ...rest),
    );
    show();
    expect(await screen.findByText('Không tải được lịch hẹn.', { exact: false })).toBeTruthy();
    expect(gridTable()).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  });

  it('is not empty when there are no shifts but there is approved time off', async () => {
    respond({ shifts: [], timeOff: () => ok({ items: [timeOffItem('u1', 'approved')] }) });
    show();
    const table = await waitFor(gridTable);
    await waitFor(() => expect(within(table).getAllByText('Nghỉ phép').length).toBeGreaterThan(0));
    expect(screen.queryByText('Chưa có ca trong ngày này.')).toBeNull();
  });

  it('is not empty when there are no shifts but there is an appointment (week tab)', async () => {
    mocks.search = `tab=tuan&date=${D}`;
    respond({ shifts: [], appts: [appt()] });
    show();
    expect((await screen.findAllByText('Khách Lan')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Chưa có ca trong tuần này.')).toBeNull();
  });

  it('names a column for a performer outside the roster even without a name', async () => {
    respond({ appts: [appt({ performerUserId: 'u9', performerName: null })] });
    show();
    const table = await waitFor(gridTable);
    await within(table).findByRole('link', { name: /Khách Lan/ });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toContain('Nhân viên');
  });

  it('the week tab shows a day picker and one agenda for the selected day', async () => {
    mocks.search = `tab=tuan&date=${D}`;
    show();
    const group = await screen.findByRole('group', { name: 'Chọn ngày trong tuần' });
    const chips = within(group).getAllByRole('button');
    expect(chips).toHaveLength(7);
    expect(chips[0]?.getAttribute('aria-pressed')).toBe('true');
    const regions = screen.getAllByRole('region', { name: /\d\d\/11/ });
    expect(regions).toHaveLength(1);
    expect(regions[0]?.getAttribute('aria-label')).toMatch(/16\/11/);
  });

  it('selecting another day chip swaps the single agenda', async () => {
    mocks.search = `tab=tuan&date=${D}`;
    show();
    const group = await screen.findByRole('group', { name: 'Chọn ngày trong tuần' });
    fireEvent.click(within(group).getByRole('button', { name: /18\/11/ }));
    const regions = screen.getAllByRole('region', { name: /\d\d\/11/ });
    expect(regions).toHaveLength(1);
    expect(regions[0]?.getAttribute('aria-label')).toMatch(/18\/11/);
    expect(screen.queryByRole('region', { name: /16\/11/ })).toBeNull();
    expect(
      within(group)
        .getByRole('button', { name: /18\/11/ })
        .getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('shows the day empty message in the agenda when the selected day has no shifts', async () => {
    mocks.search = `tab=tuan&date=${D}`;
    show();
    const group = await screen.findByRole('group', { name: 'Chọn ngày trong tuần' });
    fireEvent.click(within(group).getByRole('button', { name: /17\/11/ }));
    expect(await screen.findByText('Chưa có ca trong ngày này.')).toBeTruthy();
    expect(screen.queryByText('Chưa có ca trong tuần này.')).toBeNull();
  });

  it('moves the week from the picked day with the next period button', async () => {
    mocks.search = `tab=tuan&date=${D}`;
    show();
    const group = await screen.findByRole('group', { name: 'Chọn ngày trong tuần' });
    fireEvent.click(within(group).getByRole('button', { name: /18\/11/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Kỳ sau' }));
    expect(mocks.replace).toHaveBeenCalledWith(expect.stringContaining('date=2026-11-25'), {
      scroll: false,
    });
  });

  it('shows the sole own-scope person in the agenda with seven chips', async () => {
    mocks.search = `tab=tuan&date=${D}`;
    const own = { all: false, branchIds: [], assigned: false, own: true };
    respond({ performers: [AN], shifts: [shift(AN.userId)] });
    show({ ...makeMe(), permissions: { 'shift.view': own, 'appointment.view': own } });
    const group = await screen.findByRole('group', { name: 'Chọn ngày trong tuần' });
    expect(within(group).getAllByRole('button')).toHaveLength(7);
    expect(screen.getAllByRole('heading', { name: 'An Nguyễn', level: 3 })).toHaveLength(1);
  });

  it('makes every header of the week table sticky', async () => {
    mocks.search = `tab=tuan&date=${D}`;
    show();
    const table = await screen.findByRole('table', { name: 'Lịch làm việc theo tuần' });
    const headers = [
      ...within(table).getAllByRole('columnheader'),
      ...within(table).getAllByRole('rowheader'),
    ];
    expect(headers.length).toBeGreaterThan(0);
    for (const header of headers) expect(header.className).toContain('sticky');
  });
});
