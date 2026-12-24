// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { myDayKey } from '../lib/my-day/model';
import { useState } from 'react';
import { MyDayPage } from '../components/my-day/my-day-page';
import { json, mockApi, ownerMe, problem, renderScreen, uid } from './helpers/api-harness';

let forceRerender: () => void = () => {};
function Rerenderable() {
  const [, setTick] = useState(0);
  forceRerender = () => setTick((n) => n + 1);
  return <MyDayPage />;
}

const mocks = vi.hoisted(() => ({ search: '', replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock('@/lib/realtime/realtime-provider', () => ({ useRealtimeSync: vi.fn() }));
vi.mock('../components/appointments/appointment-sheet', () => ({
  AppointmentSheet: () => <div>sheet</div>,
}));

const A = uid(50);
const appt = (over: Record<string, unknown> = {}) => ({
  id: A,
  branchId: uid(2),
  startsAt: '2026-11-15T02:00:00Z',
  endsAt: '2026-11-15T03:00:00Z',
  status: 'confirmed',
  version: 1,
  serviceName: 'Peel da',
  resourceId: null,
  resourceName: 'Phòng 2',
  customer: { id: uid(60), name: 'Chị Ngọc' },
  contactPhoneE164: '09xx xxx 123',
  performerAckAt: null,
  ...over,
});
const today = (over: Record<string, unknown> = {}) => ({
  date: '2026-11-15',
  appointments: [appt()],
  shifts: [
    {
      branchId: uid(2),
      workDate: '2026-11-15',
      startsAt: '2026-11-15T01:00:00Z',
      endsAt: '2026-11-15T05:00:00Z',
    },
    {
      branchId: uid(2),
      workDate: '2026-11-16',
      startsAt: '2026-11-16T06:00:00Z',
      endsAt: '2026-11-16T10:00:00Z',
    },
  ],
  timeOff: [],
  offToday: null,
  ...over,
});

const ALL = { all: true, branchIds: [] as string[], assigned: false, own: false };
const staffMe = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'appointment.view': ALL, 'shift.view': ALL },
};

function script(body: () => Response, ack?: () => Response, who: unknown = staffMe) {
  return mockApi(({ path, method }) => {
    if (path === '/me') return json(who);
    if (path === '/me/schedule') return json({ days: [], timeOff: [] });
    if (path === '/me/today') return body();
    if (method === 'POST' && path === `/appointments/${A}/ack`) return ack?.();
    return undefined;
  });
}
const countOf = (calls: { path: string }[], path: string) =>
  calls.filter((c) => c.path === path).length;

beforeEach(() => {
  mocks.search = '';
  mocks.replace.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('my day page', () => {
  it('with only shift.view shows the schedule and never calls /me/today', async () => {
    const who = { ...ownerMe, permissions: { 'shift.view': ALL } };
    const calls = script(() => json(today()), undefined, who);
    renderScreen(<MyDayPage />);
    expect(await screen.findByText('Ca làm của tôi')).toBeTruthy();
    expect(screen.queryByText('403')).toBeNull();
    expect(calls.some((c) => c.path === '/me/today')).toBe(false);
  });

  it('counts today appointments on the schedule strip chip', async () => {
    script(() => json(today()));
    renderScreen(<MyDayPage />);
    expect(await screen.findByRole('button', { name: /1 lịch hẹn/ })).toBeTruthy();
  });

  it('without shift.view shows the forbidden page', async () => {
    const who = { ...ownerMe, permissions: { 'appointment.view': ALL } };
    script(() => json(today()), undefined, who);
    renderScreen(<MyDayPage />);
    await waitFor(() => expect(screen.queryByText('Ca làm của tôi')).toBeNull());
    expect(screen.queryByText('Chị Ngọc')).toBeNull();
    expect(await screen.findByText('403')).toBeTruthy();
  });

  it('acks once, then shows the time and no button', async () => {
    const calls = script(
      () => json(today()),
      () => json({ id: A, performerAckAt: '2026-11-15T02:30:00Z' }),
    );
    renderScreen(<MyDayPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Đã nhận' }));
    expect(await screen.findByText(/Đã nhận lúc 09:30/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Đã nhận' })).toBeNull();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('404 on ack shows the message and reloads', async () => {
    const calls = script(
      () => json(today()),
      () => problem(404, 'NOT_FOUND'),
    );
    renderScreen(<MyDayPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Đã nhận' }));
    expect(await screen.findByText('Lịch không còn trong danh sách của bạn')).toBeTruthy();
    await waitFor(() => expect(countOf(calls, '/me/today')).toBe(2));
  });

  it('a valid id that is not listed says so and calls nothing else', async () => {
    mocks.search = `appointment=${uid(99)}`;
    const calls = script(() => json(today()));
    renderScreen(<MyDayPage />);
    expect(await screen.findByText('Không còn xem được lịch này')).toBeTruthy();
    expect(
      calls
        .map((c) => c.path)
        .filter((p) => p !== '/me' && p !== '/me/today' && p !== '/me/schedule'),
    ).toEqual([]);
    expect(mocks.replace).toHaveBeenCalledWith('/lich-cua-toi');
  });

  it('marks the pushed appointment as current', async () => {
    mocks.search = `appointment=${A}`;
    script(() => json(today()));
    renderScreen(<MyDayPage />);
    await screen.findByText(/Peel da/);
    await waitFor(() => expect(document.querySelector('[aria-current="true"]')).not.toBeNull());
  });

  it('keeps the highlight after the param is removed', async () => {
    mocks.search = `appointment=${A}`;
    mocks.replace.mockImplementation(() => {
      mocks.search = '';
    });
    script(() => json(today()));
    renderScreen(<Rerenderable />);
    await screen.findByText(/Peel da/);
    await waitFor(() => expect(mocks.replace).toHaveBeenCalled());
    act(() => forceRerender());
    expect(document.querySelector('[aria-current="true"]')).not.toBeNull();
    mocks.replace.mockReset();
  });

  it('keeps the not-visible notice after the param is removed', async () => {
    mocks.search = `appointment=${uid(99)}`;
    mocks.replace.mockImplementation(() => {
      mocks.search = '';
    });
    script(() => json(today()));
    renderScreen(<Rerenderable />);
    await screen.findByText('Không còn xem được lịch này');
    await waitFor(() => expect(mocks.replace).toHaveBeenCalled());
    act(() => forceRerender());
    expect(screen.getByText('Không còn xem được lịch này')).toBeTruthy();
    mocks.replace.mockReset();
  });

  it('does not report missing from a stale cache, highlights after refetch', async () => {
    mocks.search = `appointment=${A}`;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(myDayKey(ownerMe.user.id), today({ appointments: [] }));
    script(() => json(today()));
    renderScreen(<MyDayPage />, client);
    await screen.findByText(/Peel da/);
    expect(screen.queryByText('Không còn xem được lịch này')).toBeNull();
    expect(document.querySelector('[aria-current="true"]')).not.toBeNull();
  });

  it('shows the masked phone as the server sent it', async () => {
    script(() => json(today()));
    renderScreen(<MyDayPage />);
    expect(await screen.findByText(/09xx xxx 123/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\d{10}/);
  });

  it('shows time off, no shift and tomorrow shifts', async () => {
    script(() => json(today({ offToday: 'time_off', appointments: [] })));
    renderScreen(<MyDayPage />);
    expect(await screen.findByText('Bạn nghỉ hôm nay')).toBeTruthy();
    expect(screen.getByText('Hôm nay bạn chưa có lịch hẹn.')).toBeTruthy();
    expect(screen.getByText(/Ngày mai: 13:00–17:00/)).toBeTruthy();
    cleanup();
    script(() => json(today({ offToday: 'no_shift' })));
    renderScreen(<MyDayPage />);
    expect(await screen.findByText('Chưa xếp ca hôm nay')).toBeTruthy();
  });

  it.each([
    { name: 'without exception shifts', shifts: [] },
    { name: 'with an exception tomorrow only', shifts: today().shifts.slice(1) },
  ])('hides the today shift line on a weekly schedule day $name', async ({ shifts }) => {
    script(() => json(today({ offToday: null, shifts, appointments: [] })));
    renderScreen(<MyDayPage />);
    await screen.findByText('Hôm nay bạn chưa có lịch hẹn.');
    expect(screen.queryByText(/^Ca hôm nay:/)).toBeNull();
    expect(screen.queryByText('Bạn nghỉ hôm nay')).toBeNull();
    expect(screen.queryByText('Chưa xếp ca hôm nay')).toBeNull();
    if (shifts.length > 0) expect(screen.getByText(/Ngày mai: 13:00–17:00/)).toBeTruthy();
  });

  it('shows the current shift range when an exception exists', async () => {
    script(() => json(today()));
    renderScreen(<MyDayPage />);
    expect(await screen.findByText(/Ca hôm nay: 08:00–12:00/)).toBeTruthy();
  });

  it('403 shows the forbidden page', async () => {
    script(() => problem(403, 'PERMISSION_DENIED'));
    renderScreen(<MyDayPage />);
    expect(await screen.findByText('403')).toBeTruthy();
  });
});
