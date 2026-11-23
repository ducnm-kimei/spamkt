// @vitest-environment jsdom
import * as shared from '@spamkt/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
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
const today = shared.utcMsToLocal(Date.now()).date;
const scope = (own: boolean) => ({ all: false, branchIds: [BRANCH], assigned: false, own });
const meBody = (permissions: Record<string, unknown>) => ({
  user: { id: ME, fullName: 'KTV', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [{ branch: { id: BRANCH, name: 'Cơ sở Q1' }, role: roleOf(32, 'KTV') }],
  branches: [{ id: BRANCH, name: 'Cơ sở Q1' }],
  permissions,
});
const ktv = meBody({ 'shift.register': scope(true) });
const managerOnly = meBody({ 'shift.manage': { ...scope(false), all: true } });
const item = (n: number, userId: string, status: string, over = {}) => ({
  id: uid(n),
  branchId: BRANCH,
  userId,
  requestedBy: userId,
  startsAt: '2026-12-01T00:00:00.000Z',
  endsAt: '2026-12-02T00:00:00.000Z',
  allDay: true,
  reason: null,
  status,
  version: 4,
  decidedAt: null,
  decidedBy: null,
  decisionReason: null,
  ...over,
});
const base = `/branches/${BRANCH}`;

function setup({
  me = ktv as unknown,
  timeOff = [] as unknown[],
  onRequest,
}: { me?: unknown; timeOff?: unknown[]; onRequest?: (call: Call) => Response | undefined } = {}) {
  const calls = mockApi((call) => {
    const custom = onRequest?.(call);
    if (custom) return custom;
    if (call.path === '/me') return json(me);
    if (call.method === 'GET' && call.path === `${base}/time-off`) return json({ items: timeOff });
    if (call.method === 'GET' && call.path === `${base}/shift-swaps`) return json({ items: [] });
    if (call.method === 'GET' && call.path === `${base}/shifts`)
      return json({ items: [], performers: [], performersTruncated: false });
    if (call.method === 'GET' && call.path === `${base}/shift-templates`)
      return json({ items: [], suggestable: false });
    return undefined;
  });
  renderScreen(<RequestsPage />);
  return calls;
}
const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET');
const timeOffGets = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === `${base}/time-off`);

describe('own requests page', () => {
  it('sends an all-day request and reloads the list', async () => {
    // A 2xx body is required: unwrap treats an empty 204 as an invalid response.
    const calls = setup({
      onRequest: (call) =>
        call.method === 'POST' ? json(item(44, ME, 'pending'), 201) : undefined,
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Xin nghỉ' }));
    fireEvent.change(screen.getByLabelText('Lý do (không bắt buộc)'), {
      target: { value: ' việc nhà ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi yêu cầu' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      method: 'POST',
      path: `${base}/time-off`,
      body: { allDay: true, fromDate: today, toDate: today, reason: 'việc nhà' },
    });
    expect(writes(calls)[0]?.body).not.toHaveProperty('userId');
    await waitFor(() => expect(timeOffGets(calls).length).toBeGreaterThanOrEqual(2));
  });

  it('shows only own rows and a cancel button only on own pending rows', async () => {
    const calls = setup({
      timeOff: [
        item(40, ME, 'pending', { reason: 'Của tôi chờ' }),
        item(41, uid(9), 'pending', { reason: 'Người khác' }),
        item(42, ME, 'approved', { reason: 'Của tôi duyệt' }),
      ],
    });
    await screen.findByText('Của tôi chờ');
    expect(screen.queryByText('Người khác')).toBeNull();
    const buttons = screen.getAllByRole('button', { name: 'Hủy yêu cầu' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0] as HTMLElement);
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận hủy' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      method: 'POST',
      path: `${base}/time-off/${uid(40)}/cancel`,
      body: { version: 4 },
    });
  });

  it('hides the write buttons from a manager without shift.register', async () => {
    setup({ me: managerOnly, timeOff: [item(43, uid(9), 'pending')] });
    await screen.findByText('Không có yêu cầu cần xử lý.');
    expect(screen.queryByRole('button', { name: 'Xin nghỉ' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Xin đổi ca' })).toBeNull();
  });

  it('keeps the form and shows the overlap error on 409', async () => {
    setup({
      onRequest: (call) => (call.method === 'POST' ? problem(409, 'TIME_OFF_OVERLAP') : undefined),
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Xin nghỉ' }));
    fireEvent.change(screen.getByLabelText('Lý do (không bắt buộc)'), {
      target: { value: 'giữ lại' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi yêu cầu' }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(/đã có yêu cầu nghỉ/)).toBeTruthy();
    expect((screen.getByLabelText('Lý do (không bắt buộc)') as HTMLTextAreaElement).value).toBe(
      'giữ lại',
    );
  });

  it('shows a permission error on 403', async () => {
    setup({
      onRequest: (call) => (call.method === 'POST' ? problem(403, 'PERMISSION_DENIED') : undefined),
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Xin nghỉ' }));
    fireEvent.click(screen.getByRole('button', { name: 'Gửi yêu cầu' }));
    expect(await screen.findByText(/không có quyền/)).toBeTruthy();
  });

  it('shows the empty state', async () => {
    setup();
    expect(await screen.findByText('Không có yêu cầu cần xử lý.')).toBeTruthy();
  });

  it('shows a load error with retry', async () => {
    setup({
      onRequest: (call) =>
        call.method === 'GET' && call.path === `${base}/time-off`
          ? problem(500, 'INTERNAL')
          : undefined,
    });
    expect(await screen.findByText('Không tải được yêu cầu của bạn.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  });
});
