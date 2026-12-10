// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RequestsPage } from '../components/shifts/requests/requests-page';
import {
  json,
  mockApi,
  polyfillDialog,
  problem,
  renderScreen,
  roleOf,
  uid,
  type Call,
} from './helpers/api-harness';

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
const ME = uid(5);
const OTHER = uid(9);
const base = `/branches/${BRANCH}`;
const meBody = (permissions: Record<string, unknown>) => ({
  user: { id: ME, fullName: 'QL', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [{ branch: { id: BRANCH, name: 'Cơ sở Q1' }, role: roleOf(32, 'QL') }],
  branches: [{ id: BRANCH, name: 'Cơ sở Q1' }],
  permissions,
});
const all = { all: true, branchIds: [], assigned: false, own: false };
const manager = meBody({ 'shift.manage': all });
const registerOnly = meBody({
  'shift.register': { all: false, branchIds: [BRANCH], assigned: false, own: true },
});
const off = (n: number, userId: string, over = {}) => ({
  id: uid(n),
  branchId: BRANCH,
  userId,
  requestedBy: userId,
  startsAt: '2026-12-01T00:00:00.000Z',
  endsAt: '2026-12-02T00:00:00.000Z',
  allDay: true,
  reason: 'Việc nhà',
  status: 'pending',
  version: 7,
  decidedAt: null,
  decidedBy: null,
  decisionReason: null,
  ...over,
});
const apptId = (i: number) => uid(60 + i);
const detailOf = (n: number, ids: string[], count?: number) => ({
  request: off(n, OTHER),
  affectedAppointmentIds: ids,
  ...(count === undefined ? {} : { affectedCount: count }),
});
const appt = (id: string) => ({
  id,
  startsAt: '2026-12-01T03:00:00.000Z',
  serviceName: 'Massage',
  customer: { id: null, name: 'Khách A' },
});

function setup(
  opts: {
    me?: unknown;
    items?: unknown[];
    ids?: string[];
    count?: number;
    on?: (c: Call) => Response | undefined;
  } = {},
) {
  const items = opts.items ?? [off(40, OTHER)];
  const calls = mockApi((call) => {
    const custom = opts.on?.(call);
    if (custom) return custom;
    if (call.path === '/me') return json(opts.me ?? manager);
    if (call.method === 'GET' && call.path === `${base}/time-off`) return json({ items });
    if (call.method === 'GET' && call.path === `${base}/time-off/${uid(40)}`)
      return json(detailOf(40, opts.ids ?? [], opts.count));
    if (call.method === 'GET' && call.path === `${base}/shift-swaps`) return json({ items: [] });
    if (call.method === 'GET' && call.path === `${base}/shifts`)
      return json({
        items: [],
        performers: [{ userId: OTHER, displayName: 'Lan', isDoctor: false, isPerformer: true }],
        performersTruncated: false,
      });
    if (call.method === 'GET' && call.path === `${base}/shift-templates`)
      return json({ items: [], suggestable: false });
    if (call.method === 'GET' && call.path.startsWith('/appointments/'))
      return call.path.endsWith(apptId(3))
        ? problem(404, 'NOT_FOUND')
        : json(appt(call.path.split('/')[2] ?? ''));
    return undefined;
  });
  renderScreen(<RequestsPage />);
  return calls;
}
const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET');
const openPending = async () =>
  fireEvent.click(await screen.findByRole('tab', { name: 'Chờ duyệt' }));
const ids = (n: number) => Array.from({ length: n }, (_, i) => apptId(i));

describe('manager decision tab', () => {
  it('shows the tab with the staff name and hides own requests', async () => {
    setup({ items: [off(40, OTHER), off(41, ME, { reason: 'Lý do riêng' })] });
    await openPending();
    await screen.findByText('Lan');
    expect(screen.queryByText('Lý do riêng')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Duyệt' })).toHaveLength(1);
  });

  it('has no tab for register-only users', async () => {
    setup({ me: registerOnly });
    await screen.findByRole('button', { name: 'Xin nghỉ' });
    expect(screen.queryByRole('tab', { name: 'Chờ duyệt' })).toBeNull();
  });

  it('asks for confirmation naming 2 appointments before approving', async () => {
    const calls = setup({
      ids: ids(2),
      on: (c) => (c.method === 'POST' ? json(detailOf(40, [])) : undefined),
    });
    await openPending();
    fireEvent.click(await screen.findByRole('button', { name: 'Duyệt' }));
    await screen.findByText(/Còn 2 lịch hẹn/);
    expect(writes(calls)).toHaveLength(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Vẫn duyệt' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      path: `${base}/time-off/${uid(40)}/approve`,
      body: { version: 7 },
    });
  });

  it.each([
    [0, 0, 0],
    [3, 3, 0],
    [10, 10, 0],
    [25, 10, 15],
  ])('lists %i affected ids as %i rows', async (n, rows, more) => {
    setup({ ids: ids(n), count: n });
    await openPending();
    fireEvent.click(await screen.findByRole('button', { name: 'Xem lịch ảnh hưởng' }));
    if (n === 0) return void (await screen.findByText('Không có lịch hẹn bị ảnh hưởng.'));
    await waitFor(() =>
      expect(
        screen.getAllByRole('link', { name: 'Mở lịch hẹn' }).length +
          screen.queryAllByText('Không còn xem được lịch này').length,
      ).toBe(rows),
    );
    if (more) screen.getByText(`và ${more} lịch khác`);
  });

  it('shows a gone row for a 404 appointment', async () => {
    setup({ ids: ids(4) });
    await openPending();
    fireEvent.click(await screen.findByRole('button', { name: 'Xem lịch ảnh hưởng' }));
    await screen.findByText('Không còn xem được lịch này');
    expect(screen.getAllByRole('link', { name: 'Mở lịch hẹn' })).toHaveLength(3);
  });

  it('blocks empty and over-long reasons, sends 200 characters', async () => {
    const calls = setup({ on: (c) => (c.method === 'POST' ? json(detailOf(40, [])) : undefined) });
    await openPending();
    fireEvent.click(await screen.findByRole('button', { name: 'Từ chối' }));
    const field = await screen.findByLabelText('Lý do từ chối');
    const send = () => screen.getAllByRole('button', { name: 'Từ chối' }).at(-1) as HTMLElement;
    fireEvent.change(field, { target: { value: '   ' } });
    fireEvent.click(send());
    fireEvent.change(field, { target: { value: 'a'.repeat(201) } });
    fireEvent.click(send());
    expect(writes(calls)).toHaveLength(0);
    fireEvent.change(field, { target: { value: 'a'.repeat(200) } });
    await waitFor(() => expect(send().getAttribute('aria-disabled')).toBe('false'));
    fireEvent.click(send());
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      path: `${base}/time-off/${uid(40)}/reject`,
      body: { version: 7, reason: 'a'.repeat(200) },
    });
  });

  it.each([
    ['VERSION_CONFLICT', 409],
    ['INVALID_TRANSITION', 409],
  ])('reloads the list on %s', async (code, status) => {
    const calls = setup({ on: (c) => (c.method === 'POST' ? problem(status, code) : undefined) });
    await openPending();
    fireEvent.click(await screen.findByRole('button', { name: 'Duyệt' }));
    const lastApprove = () =>
      screen.getAllByRole('button', { name: 'Duyệt' }).at(-1) as HTMLElement;
    await waitFor(() => expect(lastApprove().getAttribute('aria-disabled')).toBe('false'));
    fireEvent.click(lastApprove());
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === 'GET' && c.path === `${base}/time-off`).length,
      ).toBeGreaterThanOrEqual(2),
    );
  });

  it.each([
    ['VERSION_CONFLICT', 409, 'Yêu cầu vừa được người khác xử lý.'],
    ['INVALID_TRANSITION', 409, 'Yêu cầu đã được quyết định.'],
    ['PERMISSION_DENIED', 403, 'Bạn không có quyền xử lý yêu cầu này.'],
    ['NOT_FOUND', 404, 'Yêu cầu không còn trong phạm vi.'],
  ])('keeps the dialog open with a message on %s', async (code, status, text) => {
    setup({ on: (c) => (c.method === 'POST' ? problem(status, code) : undefined) });
    await openPending();
    fireEvent.click(await screen.findByRole('button', { name: 'Duyệt' }));
    const lastApprove = () =>
      screen.getAllByRole('button', { name: 'Duyệt' }).at(-1) as HTMLElement;
    await waitFor(() => expect(lastApprove().getAttribute('aria-disabled')).toBe('false'));
    fireEvent.click(lastApprove());
    await screen.findByText(text);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('keeps the dialog open on SHIFT_OVERLAP', async () => {
    setup({ on: (c) => (c.method === 'POST' ? problem(409, 'SHIFT_OVERLAP') : undefined) });
    await openPending();
    fireEvent.click(await screen.findByRole('button', { name: 'Duyệt' }));
    const lastApprove = () =>
      screen.getAllByRole('button', { name: 'Duyệt' }).at(-1) as HTMLElement;
    await waitFor(() => expect(lastApprove().getAttribute('aria-disabled')).toBe('false'));
    fireEvent.click(lastApprove());
    await screen.findByText('Ca mới chồng với ca đang có; yêu cầu vẫn chờ duyệt.');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});
