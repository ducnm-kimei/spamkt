// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const B = uid(2);
const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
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

describe('my schedule section', () => {
  it('shows 14 rows with hours', async () => {
    script(me, () => json({ days: weeklyDays(), timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    expect(await screen.findAllByText('08:00–17:00')).toHaveLength(14);
  });

  it('shows leave chips and the three statuses', async () => {
    script(me, () =>
      json({
        days: weeklyDays(),
        timeOff: [request(1, 1, 'approved'), request(2, 3, 'pending'), request(3, 5, 'rejected')],
      }),
    );
    renderScreen(<MyScheduleSection me={me as never} />);
    expect(await screen.findByText('Nghỉ đã duyệt')).toBeTruthy();
    expect(screen.getByText('Nghỉ chờ duyệt')).toBeTruthy();
    expect(screen.getByText('Đã duyệt')).toBeTruthy();
    expect(screen.getByText('Chờ duyệt')).toBeTruthy();
    expect(screen.getByText('Bị từ chối')).toBeTruthy();
  });

  it('empty data says so', async () => {
    script(me, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    expect(await screen.findByText('Bạn chưa có yêu cầu nghỉ nào.')).toBeTruthy();
    expect(screen.getAllByText('Không có ca')).toHaveLength(14);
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

  it('opens the leave dialog with shift.register', async () => {
    script(me, () => json({ days: [], timeOff: [] }));
    renderScreen(<MyScheduleSection me={me as never} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xin nghỉ' }));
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
    const link = await screen.findByRole('link', { name: 'Xin nghỉ' });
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
