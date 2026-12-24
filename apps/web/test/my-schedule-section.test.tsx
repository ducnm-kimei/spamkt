// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MyScheduleSection } from '../components/my-day/my-schedule-section';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
} from './helpers/api-harness';

vi.mock('@/lib/realtime/realtime-provider', () => ({ useRealtimeSync: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const ALL = { all: true, branchIds: [] as string[], assigned: false, own: false };
const OWN = { ...ALL, all: false, own: true };
const me = {
  ...ownerMe,
  branches: [{ id: uid(2), name: 'Cơ sở Q1' }],
  permissions: { 'shift.view': ALL, 'shift.register': OWN },
};
const viewOnly = { ...ownerMe, permissions: { 'shift.view': ALL } };

beforeAll(() => polyfillDialog());
// 2026-11-16 is a Monday; 03:00Z is 10:00 in Asia/Ho_Chi_Minh.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-16T03:00:00Z'));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const B = uid(2);
const today = '2026-11-16';
const addDays = (date: string, n: number) =>
  new Date(Date.parse(date) + n * 86_400_000).toISOString().slice(0, 10);
const at = (date: string, time: string) => new Date(`${date}T${time}:00+07:00`).toISOString();
const request = (n: number, offset: number, status: string) => ({
  id: uid(70 + n),
  branchId: B,
  startsAt: at(addDays(today, offset), '00:00'),
  endsAt: at(addDays(today, offset + 1), '00:00'),
  allDay: true,
  status,
  version: 1,
});
const weeklyDays = () =>
  Array.from({ length: 14 }, (_, i) => {
    const date = addDays(today, i);
    return {
      date,
      branchId: B,
      source: 'weekly',
      segments: [{ startsAt: at(date, '08:00'), endsAt: at(date, '17:00') }],
    };
  });

function script(who: unknown, schedule: () => Response) {
  return mockApi(({ path }) => {
    if (path === '/me') return json(who);
    if (path === '/me/schedule') return schedule();
    return undefined;
  });
}

const chip = (name: RegExp | string) => screen.getByRole('button', { name });
const strip = () => screen.getByRole('group', { name: 'Chọn ngày' });
const weekLabel = () => screen.getByText(/^Tuần \d/).textContent;
// The page also has the outer section and the toast region; pick the day detail by its name.
const DETAIL = { name: /^Chi tiết / };

describe('my schedule section', () => {
  it('shows a 7-day strip and only the selected day hours', async () => {
    script(me, () => json({ days: weeklyDays(), timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    expect(await screen.findAllByText('08:00–17:00')).toHaveLength(1);
    expect(within(strip()).getAllByRole('button')).toHaveLength(7);
    const todayChip = within(strip()).getAllByRole('button')[0]!;
    expect(todayChip.getAttribute('aria-pressed')).toBe('true');
    expect(todayChip.getAttribute('aria-current')).toBe('date');
  });

  it('shows leave on the selected day and the three statuses', async () => {
    script(me, () =>
      json({
        days: weeklyDays(),
        timeOff: [request(1, 1, 'approved'), request(2, 3, 'pending'), request(3, 5, 'rejected')],
      }),
    );
    renderScreen(<MyScheduleSection me={me as never} />);
    const leaveChip = await screen.findByRole('button', { name: /nghỉ đã duyệt/ });
    fireEvent.click(leaveChip);
    const region = screen.getByRole('region', DETAIL);
    expect(within(region).getByText('08:00–17:00')).toBeTruthy();
    expect(within(region).queryByText('Bạn nghỉ ngày này')).toBeNull();
    expect(within(region).getByText('Nghỉ đã duyệt')).toBeTruthy();
    expect(screen.getByText('Đã duyệt')).toBeTruthy();
    expect(screen.getByText('Chờ duyệt')).toBeTruthy();
    expect(screen.getByText('Bị từ chối')).toBeTruthy();
  });

  it('empty data shows one summary line and no per-day rows', async () => {
    script(me, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    expect(await screen.findByText('Bạn chưa có yêu cầu nghỉ nào.')).toBeTruthy();
    expect(screen.getAllByText('14 ngày tới chưa có ca hay lịch hẹn.')).toHaveLength(1);
    expect(screen.queryByText(/: không có ca$/)).toBeNull();
    expect(within(screen.getByRole('region', DETAIL)).getByText('Chưa xếp ca')).toBeTruthy();
  });

  it('lists empty runs of 3 days or more only', async () => {
    const days = [0, 5, 7, 10].map((i) => weeklyDays()[i]!);
    script(me, () => json({ days, timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    expect(await screen.findByText('17–20/11: không có ca')).toBeTruthy();
    expect(screen.getByText('27–29/11: không có ca')).toBeTruthy();
    expect(screen.queryByText(/^22\/11/)).toBeNull();
    expect(screen.queryByText(/^24–25\/11/)).toBeNull();
  });

  it('counts today appointments on the chip and the detail', async () => {
    script(me, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} todayAppointments={2} />);
    expect(await screen.findByText('2 lịch hẹn hôm nay, xem ở trên')).toBeTruthy();
    expect(chip(/2 lịch hẹn/).getAttribute('aria-current')).toBe('date');
    expect(screen.queryByText('14 ngày tới chưa có ca hay lịch hẹn.')).toBeNull();
    const others = within(strip())
      .getAllByRole('button')
      .filter((b) => b.getAttribute('aria-current') !== 'date');
    expect(others.some((b) => /lịch hẹn/.test(b.getAttribute('aria-label') ?? ''))).toBe(false);
  });

  it('navigates weeks inside the 14-day window', async () => {
    script(me, () => json({ days: weeklyDays(), timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    await screen.findAllByText('08:00–17:00');
    const prev = screen.getByRole('button', { name: 'Tuần trước' }) as HTMLButtonElement;
    const next = screen.getByRole('button', { name: 'Tuần sau' }) as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    const first = weekLabel();
    fireEvent.click(next);
    expect(weekLabel()).not.toBe(first);
    expect(next.disabled).toBe(true);
    expect(prev.disabled).toBe(false);
  });

  it('disables chips outside the window', async () => {
    vi.setSystemTime(new Date('2026-12-16T03:00:00Z'));
    script(me, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    await screen.findByText('Bạn chưa có yêu cầu nghỉ nào.');
    const buttons = within(strip()).getAllByRole('button') as HTMLButtonElement[];
    expect(buttons.filter((b) => b.disabled)).toHaveLength(2);
    expect(buttons[0]!.getAttribute('aria-label')).toContain('ngoài 14 ngày tới');
  });

  it('shows "Hôm nay" only away from today and returns to it', async () => {
    script(me, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    await screen.findByText('Bạn chưa có yêu cầu nghỉ nào.');
    expect(screen.queryByRole('button', { name: 'Hôm nay' })).toBeNull();
    fireEvent.click(within(strip()).getAllByRole('button')[2]!);
    expect(within(strip()).getAllByRole('button')[2]!.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Hôm nay' }));
    expect(within(strip()).getAllByRole('button')[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Hôm nay' })).toBeNull();
  });

  it('uses the Asia/Ho_Chi_Minh date for today', async () => {
    vi.setSystemTime(new Date('2026-11-22T17:30:00Z'));
    script(me, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    await screen.findByText('Bạn chưa có yêu cầu nghỉ nào.');
    const selected = within(strip())
      .getAllByRole('button')
      .find((b) => b.getAttribute('aria-pressed') === 'true');
    expect(selected?.getAttribute('aria-label')).toContain('23/11');
  });

  it('keeps the strip inside 390px: seven columns, no horizontal scroll', async () => {
    script(me, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    await screen.findByText('Bạn chưa có yêu cầu nghỉ nào.');
    const cls = strip().className;
    expect(cls).toContain('grid-cols-7');
    expect(cls).toContain('min-w-0');
    expect(cls).not.toMatch(/overflow-x/);
  });

  it('shows an error and retries', async () => {
    let calls = 0;
    const log = script(me, () => {
      calls += 1;
      return calls === 1 ? problem(500, 'INTERNAL') : json({ days: [], timeOff: [] });
    });
    renderScreen(<MyScheduleSection me={me as never} />);
    expect(await screen.findByText('Không tải được ca làm của bạn.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('Bạn chưa có yêu cầu nghỉ nào.')).toBeTruthy();
    expect(log.filter((c) => c.path === '/me/schedule').length).toBeGreaterThanOrEqual(2);
  });

  it('keeps shift hours visible next to a half-day approved leave', async () => {
    const half = {
      id: uid(80),
      branchId: B,
      startsAt: at(today, '13:00'),
      endsAt: at(today, '17:00'),
      allDay: false,
      status: 'approved',
      version: 1,
    };
    script(me, () => json({ days: weeklyDays(), timeOff: [half] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    const region = await screen.findByRole('region', DETAIL);
    expect(await within(region).findByText('08:00–17:00')).toBeTruthy();
    expect(within(region).getByText('Nghỉ đã duyệt')).toBeTruthy();
    expect(within(region).queryByText('Bạn nghỉ ngày này')).toBeNull();
  });

  it('shows the on-leave line for all-day approved leave on a day without shifts', async () => {
    script(me, () => json({ days: [], timeOff: [request(5, 0, 'approved')] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    const region = await screen.findByRole('region', DETAIL);
    expect(await within(region).findByText('Bạn nghỉ ngày này')).toBeTruthy();
    expect(within(region).getByText('Nghỉ đã duyệt')).toBeTruthy();
    expect(within(region).queryByText('Chưa xếp ca')).toBeNull();
  });

  it('keeps the all-requests link for shift.manage only when the schedule fails', async () => {
    const manager = { ...ownerMe, permissions: { 'shift.view': ALL, 'shift.manage': ALL } };
    script(manager, () => problem(500, 'INTERNAL'));
    renderScreen(<MyScheduleSection me={manager as never} />);
    expect(await screen.findByText('Không tải được ca làm của bạn.')).toBeTruthy();
    const links = screen.getAllByRole('link', { name: 'Xem tất cả yêu cầu' });
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe('/lich-lam-viec/nghi');
    expect(screen.queryByRole('button', { name: 'Xin nghỉ' })).toBeNull();
  });

  it('renders the all-requests link once when data is loaded', async () => {
    script(me, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    await screen.findByText('Bạn chưa có yêu cầu nghỉ nào.');
    expect(screen.getAllByRole('link', { name: 'Xem tất cả yêu cầu' })).toHaveLength(1);
  });

  it('shows pending leave with the shift hours', async () => {
    script(me, () =>
      json({ days: weeklyDays(), timeOff: [{ ...request(4, 0, 'pending'), allDay: true }] }),
    );
    renderScreen(<MyScheduleSection me={me as never} />);
    const region = await screen.findByRole('region', DETAIL);
    expect(await within(region).findByText('08:00–17:00')).toBeTruthy();
    expect(within(region).getByText('Nghỉ chờ duyệt')).toBeTruthy();
  });

  it('keeps the leave request action when the schedule fails to load', async () => {
    script(me, () => problem(500, 'INTERNAL'));
    renderScreen(<MyScheduleSection me={me as never} />);
    expect(await screen.findByText('Không tải được ca làm của bạn.')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Xin nghỉ' })).toHaveLength(1);
  });

  it('keeps the leave request action while the schedule is loading', async () => {
    script(me, () => new Promise<Response>(() => {}) as never);
    renderScreen(<MyScheduleSection me={me as never} />);
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Xin nghỉ' })).toHaveLength(1);
  });

  it('opens the leave dialog with shift.register', async () => {
    script(me, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    const region = await screen.findByRole('region', DETAIL);
    expect(screen.getAllByRole('button', { name: 'Xin nghỉ' })).toHaveLength(1);
    const button = screen.getByRole('button', { name: 'Xin nghỉ' });
    expect(within(region).getByRole('button', { name: 'Xin nghỉ' })).toBe(button);
    fireEvent.click(button);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Xem tất cả yêu cầu' })).toBeTruthy();
  });

  it('opens the dialog for the single working branch', async () => {
    const two = {
      ...me,
      branches: [
        { id: B, name: 'A' },
        { id: uid(3), name: 'B' },
      ],
    };
    script(two, () => json({ days: weeklyDays(), timeOff: [] }));
    renderScreen(<MyScheduleSection me={two as never} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xin nghỉ' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('links to the picker page when several branches are worked', async () => {
    const C = uid(3);
    const two = {
      ...me,
      branches: [
        { id: B, name: 'A' },
        { id: C, name: 'B' },
      ],
    };
    const days = [...weeklyDays(), { ...weeklyDays()[0]!, branchId: C }];
    script(two, () => json({ days, timeOff: [] }));
    renderScreen(<MyScheduleSection me={two as never} />);
    const region = await screen.findByRole('region', DETAIL);
    expect(screen.getAllByRole('link', { name: 'Xin nghỉ' })).toHaveLength(1);
    const link = screen.getByRole('link', { name: 'Xin nghỉ' });
    expect(within(region).getByRole('link', { name: 'Xin nghỉ' })).toBe(link);
    expect(link.getAttribute('href')).toBe('/lich-lam-viec/nghi');
    expect(screen.queryByRole('button', { name: 'Xin nghỉ' })).toBeNull();
  });

  it('refetches the schedule after the dialog closes', async () => {
    const log = script(me, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xin nghỉ' }));
    const before = log.filter((c) => c.path === '/me/schedule').length;
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));
    await waitFor(() =>
      expect(log.filter((c) => c.path === '/me/schedule').length).toBeGreaterThan(before),
    );
  });

  it('hides the button and link with only shift.view', async () => {
    script(viewOnly, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={viewOnly as never} />);
    await screen.findByText('Bạn chưa có yêu cầu nghỉ nào.');
    expect(screen.queryByRole('button', { name: 'Xin nghỉ' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Xem tất cả yêu cầu' })).toBeNull();
  });

  it('asks only from/to and never /me/today', async () => {
    const calls = script(me, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    await screen.findByText('Bạn chưa có yêu cầu nghỉ nào.');
    await waitFor(() => expect(calls.some((c) => c.path === '/me/schedule')).toBe(true));
    const call = calls.find((c) => c.path === '/me/schedule');
    expect([...new URLSearchParams(call?.search).keys()].sort()).toEqual(['from', 'to']);
    expect(calls.some((c) => c.path === '/me/today')).toBe(false);
  });
});
