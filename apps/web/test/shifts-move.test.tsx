// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SchedulePage } from '../components/shifts/schedule-page';
import type { Me } from '../lib/auth/use-me';
import {
  json,
  mockApi,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams('tab=ngay&date=2026-11-16'),
}));
vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));
beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BRANCH = uid(2);
const AN = uid(10);
const BINH = uid(11);
const APPT = uid(50);
const DATE = '2026-11-16';
const scope = { all: false, branchIds: [BRANCH], assigned: false, own: false };
const me = (approve: boolean): Me => ({
  user: { id: uid(1), fullName: 'Chủ', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [{ id: BRANCH, name: 'Cơ sở Q1' }],
  permissions: {
    'shift.view': scope,
    'appointment.view': scope,
    ...(approve ? { 'appointment.approve': scope } : {}),
  },
});
const utc = (h: number, m = 0) =>
  `${DATE}T${String(h - 7).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;
const seg = (n: number, userId: string) => ({
  id: uid(n),
  branchId: BRANCH,
  userId,
  workDate: DATE,
  startsAt: utc(8),
  endsAt: utc(17),
  templateId: null,
  version: 1,
});
const appointment = {
  id: APPT,
  branchId: BRANCH,
  status: 'confirmed',
  version: 2,
  startsAt: utc(9),
  endsAt: utc(10),
  performerUserId: AN,
  performerName: 'An Nguyễn',
  serviceName: 'Massage',
  customer: { id: uid(60), name: 'Khách Một' },
};
const NEW_STARTS = '2026-11-16T03:30:00.000Z';

function setup({
  approve = true,
  patch,
}: { approve?: boolean; patch?: (call: Call) => Response | Promise<Response> } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const calls = mockApi((call) => {
    if (call.path === '/me') return json(me(approve));
    if (call.method === 'GET' && call.path === `/branches/${BRANCH}/shifts`)
      return json({
        items: [seg(20, AN), seg(21, BINH)],
        performers: [
          { userId: AN, displayName: 'An Nguyễn', isDoctor: false, isPerformer: true },
          { userId: BINH, displayName: 'Bình Trần', isDoctor: false, isPerformer: true },
        ],
        performersTruncated: false,
      });
    if (call.method === 'GET' && call.path === '/appointments')
      return json({ items: [appointment], truncated: false });
    if (call.method === 'PATCH' && call.path === `/appointments/${APPT}`)
      return patch ? patch(call) : json({ ...appointment, version: 3 });
    if (call.method === 'GET') return json({ items: [], truncated: false });
    return undefined;
  });
  renderScreen(<SchedulePage me={me(approve)} />, client);
  return { calls, client };
}

const card = async () => {
  await waitFor(() =>
    expect(document.querySelector(`[data-appointment-id="${APPT}"]`)).not.toBeNull(),
  );
  return document.querySelector(`[data-appointment-id="${APPT}"]`) as HTMLElement;
};
const where = (el: HTMLElement) => {
  const td = el.closest('td')!;
  return `${td.dataset.userId}@${td.dataset.rowMin}`;
};
const cell = (userId: string, startMin: number) =>
  document.querySelector(`td[data-user-id="${userId}"][data-row-min="${startMin}"]`) as HTMLElement;
const dt = () => ({ setData: vi.fn(), getData: () => APPT, effectAllowed: '' });
const drop = async (userId: string, startMin: number) => {
  const source = await card();
  const target = cell(userId, startMin);
  const transfer = dt();
  fireEvent.dragStart(source, { dataTransfer: transfer });
  fireEvent.dragOver(target, { dataTransfer: transfer });
  fireEvent.drop(target, { dataTransfer: transfer });
};
const patches = (calls: Call[]) => calls.filter((c) => c.method === 'PATCH');
const appointmentGets = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === '/appointments').length;

describe('moving an appointment on the day grid', () => {
  it('offers neither drag nor the button without appointment.approve', async () => {
    const { calls } = setup({ approve: false });
    const el = await card();
    expect(el.getAttribute('draggable')).toBeNull();
    expect(screen.queryByRole('button', { name: /Dời lịch hẹn/ })).toBeNull();
    fireEvent.drop(cell(BINH, 630), { dataTransfer: dt() });
    expect(patches(calls)).toHaveLength(0);
  });

  it('sends one PATCH and moves the card at once', async () => {
    let release!: (r: Response) => void;
    const { calls } = setup({ patch: () => new Promise<Response>((r) => (release = r)) });
    expect(where(await card())).toBe(`${AN}@540`);
    expect((await card()).getAttribute('draggable')).toBe('true');
    await drop(BINH, 630);
    await waitFor(() =>
      expect(where(document.querySelector(`[data-appointment-id="${APPT}"]`) as HTMLElement)).toBe(
        `${BINH}@630`,
      ),
    );
    expect(patches(calls)).toHaveLength(1);
    expect(patches(calls)[0]?.body).toEqual({
      version: 2,
      startsAt: NEW_STARTS,
      performerUserId: BINH,
    });
    release(json({ ...appointment, version: 3 }));
  });

  it('rolls back and explains a PERFORMER_OFF_SHIFT refusal', async () => {
    setup({ patch: () => problem(409, 'PERFORMER_OFF_SHIFT') });
    await drop(BINH, 630);
    expect(await screen.findByText('Người này không có ca vào giờ đó')).toBeTruthy();
    await waitFor(() =>
      expect(where(document.querySelector(`[data-appointment-id="${APPT}"]`) as HTMLElement)).toBe(
        `${AN}@540`,
      ),
    );
  });

  it('rolls back, refetches once and explains a version conflict', async () => {
    const { calls } = setup({ patch: () => problem(409, 'VERSION_CONFLICT') });
    await card();
    const before = appointmentGets(calls);
    await drop(BINH, 630);
    expect(await screen.findByText('Lịch vừa được người khác sửa, đã tải lại')).toBeTruthy();
    await waitFor(() => expect(appointmentGets(calls)).toBe(before + 1));
    expect(patches(calls)).toHaveLength(1);
    expect(where(await card())).toBe(`${AN}@540`);
  });

  it('turns the drag off after a 403', async () => {
    setup({ patch: () => problem(403, 'FORBIDDEN') });
    await drop(BINH, 630);
    await waitFor(() =>
      expect(
        document.querySelector(`[data-appointment-id="${APPT}"]`)?.getAttribute('draggable'),
      ).toBeNull(),
    );
    expect(where(await card())).toBe(`${AN}@540`);
  });

  it('refuses a drop onto a grey cell without a request and announces why', async () => {
    const { calls } = setup();
    await drop(BINH, 18 * 60);
    expect((await screen.findAllByText(/Bình Trần không có ca vào giờ đó/)).length).toBeGreaterThan(
      0,
    );
    expect(patches(calls)).toHaveLength(0);
    expect(cell(BINH, 18 * 60).getAttribute('aria-describedby')).toBeTruthy();
  });

  it('moves with the keyboard button and the dialog', async () => {
    const { calls } = setup();
    await card();
    fireEvent.click(
      (await screen.findAllByRole('button', { name: /Dời lịch hẹn 09:00–10:00/ }))[0]!,
    );
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Người thực hiện'), {
      target: { value: BINH },
    });
    fireEvent.change(within(dialog).getByLabelText('Giờ bắt đầu'), { target: { value: '630' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dời lịch' }));
    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]?.body).toEqual({
      version: 2,
      startsAt: NEW_STARTS,
      performerUserId: BINH,
    });
  });

  it('ends at the original place when a realtime invalidate races a failing PATCH', async () => {
    let fail!: () => void;
    const { calls, client } = setup({
      patch: () =>
        new Promise<Response>((resolve) => {
          fail = () => resolve(problem(409, 'SLOT_TAKEN'));
        }),
    });
    await card();
    await drop(BINH, 630);
    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['appointments'] });
    });
    await act(async () => {
      fail();
    });
    expect(await screen.findByText('Khung giờ đã có lịch')).toBeTruthy();
    await waitFor(() =>
      expect(where(document.querySelector(`[data-appointment-id="${APPT}"]`) as HTMLElement)).toBe(
        `${AN}@540`,
      ),
    );
  });
});
