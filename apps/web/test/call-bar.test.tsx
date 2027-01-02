// @vitest-environment jsdom
// S36-05; invariants 2, 7: the on-duty bar of the staff app. It only follows GET /calls.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallBar } from '../components/calls/call-bar';
import type { Me } from '../lib/auth/use-me';
import { CALL_BACK_EVENT } from '../lib/calls/events';
import { json, mockApi, problem, renderScreen, uid } from './helpers/api-harness';

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (permissions: Record<string, unknown>) =>
  ({ user: { id: uid(1) }, permissions }) as unknown as Me;
const me = meWith({ 'call.answer': ALL });

const callbackOf = (over: Record<string, unknown> = {}) => ({
  id: uid(90),
  branchId: uid(2),
  direction: 'inbound',
  status: 'callback',
  createdAt: '2027-01-02T02:05:00.000Z',
  answeredAt: null,
  staffUserId: null,
  customerId: uid(70),
  customerName: 'Thu Hà',
  customerCode: 'KH1',
  ...over,
});
// 21:30 UTC is 04:30 of the next day in Vietnam.
const UNTIL = '2027-01-02T21:30:00.000Z';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

interface Server {
  enabled?: boolean;
  onDutyUntil?: string | null;
  waiting?: number;
  callbacks?: ReturnType<typeof callbackOf>[];
  duty?: () => Response | Promise<Response>;
  done?: () => Response | undefined;
}
function setup(server: Server = {}, viewer: Me = me) {
  const calls = mockApi((c) => {
    if (c.method === 'GET' && c.path === '/calls') {
      return json({
        enabled: server.enabled ?? true,
        calls: [],
        onDutyUntil: server.onDutyUntil ?? null,
        waiting: server.waiting ?? 0,
        callbacks: server.callbacks ?? [],
      });
    }
    if (c.method === 'PUT' && c.path === '/calls/duty') {
      if (server.duty) return server.duty();
      server.onDutyUntil = c.body.onDuty ? UNTIL : null;
      return json({ onDutyUntil: server.onDutyUntil });
    }
    if (c.path.endsWith('/callback/done')) {
      if (server.done) return server.done();
      server.callbacks = server.callbacks?.filter((call) => !c.path.includes(call.id));
    }
    return undefined;
  });
  renderScreen(<CallBar me={viewer} tenantId={uid(5)} />);
  const reads = () => calls.filter((c) => c.method === 'GET' && c.path === '/calls').length;
  const writes = () => calls.filter((c) => c.method !== 'GET' && c.path.startsWith('/calls'));
  return { calls, reads, writes };
}
const bar = () => screen.findByRole('region', { name: 'Nhận cuộc gọi' });
const noBar = () => expect(screen.queryByRole('region', { name: 'Nhận cuộc gọi' })).toBeNull();
const pressed = (name: string) =>
  screen.getByRole('button', { name }).getAttribute('aria-pressed') === 'true';

describe('call bar: visibility', () => {
  it('without call.answer: no request, nothing rendered', async () => {
    const { reads } = setup({ waiting: 2 }, meWith({}));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads()).toBe(0);
    noBar();
  });

  it('calls not configured on the server: nothing rendered', async () => {
    const { reads } = setup({ enabled: false, waiting: 2, callbacks: [callbackOf()] });
    await waitFor(() => expect(reads()).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    noBar();
  });
});

describe('call bar: duty', () => {
  it('off duty with two waiting: the count and the hint', async () => {
    setup({ waiting: 2 });
    await bar();
    expect(pressed('Bật trực')).toBe(false);
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('2 khách đang chờ');
    expect(status.textContent).toContain('Bật trực để nhận cuộc gọi.');
  });

  it('on duty with one waiting: the count without the hint', async () => {
    setup({ waiting: 1, onDutyUntil: UNTIL });
    await bar();
    expect(screen.getByRole('status').textContent).toBe('1 khách đang chờ');
  });

  it('nobody waiting: the status stays mounted and empty', async () => {
    setup();
    await bar();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('switch on: pressed, with the end in Vietnam time', async () => {
    const { writes } = setup();
    await bar();
    fireEvent.click(screen.getByRole('button', { name: 'Bật trực' }));
    await screen.findByRole('button', { name: 'Đang trực' });
    expect(pressed('Đang trực')).toBe(true);
    expect(screen.getByText('Đến 04:30')).toBeTruthy();
    expect(screen.getByText('Giữ ứng dụng mở để nghe chuông.')).toBeTruthy();
    expect(writes()).toMatchObject([
      { method: 'PUT', path: '/calls/duty', body: { onDuty: true } },
    ]);
  });

  it('switch on refused with 503: says so and stays off', async () => {
    setup({ duty: () => problem(503, 'CALL_UNAVAILABLE') });
    await bar();
    fireEvent.click(screen.getByRole('button', { name: 'Bật trực' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Chưa đổi được trạng thái trực. Thử lại.',
    );
    expect(pressed('Bật trực')).toBe(false);
  });

  it('a second press while the first is pending sends nothing', async () => {
    let answer: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => (answer = resolve));
    const server: Server = { duty: () => pending };
    const { writes } = setup(server);
    await bar();
    const button = screen.getByRole('button', { name: 'Bật trực' });
    fireEvent.click(button);
    await waitFor(() => expect(button.getAttribute('aria-disabled')).toBe('true'));
    fireEvent.click(button);
    server.onDutyUntil = UNTIL;
    answer(json({ onDutyUntil: UNTIL }));
    await screen.findByRole('button', { name: 'Đang trực' });
    expect(writes()).toHaveLength(1);
  });

  it('switch off', async () => {
    const { writes } = setup({ onDutyUntil: UNTIL });
    await bar();
    fireEvent.click(screen.getByRole('button', { name: 'Đang trực' }));
    await screen.findByRole('button', { name: 'Bật trực' });
    expect(pressed('Bật trực')).toBe(false);
    expect(writes().map((c) => c.body)).toEqual([{ onDuty: false }]);
  });
});

describe('call bar: callbacks', () => {
  const two = () => [
    callbackOf(),
    callbackOf({
      id: uid(91),
      customerName: null,
      customerCode: 'KH2',
      createdAt: '2027-01-02T03:10:00.000Z',
    }),
  ];

  it('lists them in server order, without an id or a code', async () => {
    setup({ callbacks: two() });
    const region = await bar();
    expect(screen.getByText('Cần gọi lại (2)')).toBeTruthy();
    const rows = [...region.querySelectorAll('li')].map((row) => row.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('Thu Hà');
    expect(rows[0]).toContain('09:05');
    expect(rows[1]).toContain('Khách hàng');
    expect(rows[1]).toContain('10:10');
    for (const secret of ['KH1', 'KH2', uid(90), uid(91), uid(70)]) {
      expect(region.innerHTML).not.toContain(secret);
    }
  });

  it('"Gọi lại" asks the dock to call that customer', async () => {
    setup({ callbacks: two() });
    const region = await bar();
    const heard = vi.fn();
    const listen = (event: Event) => heard((event as CustomEvent<string>).detail);
    window.addEventListener(CALL_BACK_EVENT, listen);
    fireEvent.click(within(region).getByText('Cần gọi lại (2)'));
    fireEvent.click(screen.getByRole('button', { name: 'Gọi lại: Khách hàng' }));
    window.removeEventListener(CALL_BACK_EVENT, listen);
    expect(heard.mock.calls).toEqual([[uid(91)]]);
  });

  it('"Đã xử lý" settles it and reads the list again', async () => {
    const { reads, writes } = setup({ callbacks: two() });
    const region = await bar();
    fireEvent.click(within(region).getByText('Cần gọi lại (2)'));
    fireEvent.click(screen.getByRole('button', { name: 'Đã xử lý: Thu Hà' }));
    await screen.findByText('Cần gọi lại (1)');
    expect(screen.queryByText('Thu Hà')).toBeNull();
    expect(writes()).toMatchObject([{ method: 'POST', path: `/calls/${uid(90)}/callback/done` }]);
    expect(reads()).toBe(2);
  });

  it('a failed "Đã xử lý" says so and keeps the row', async () => {
    setup({ callbacks: two(), done: () => problem(500, 'INTERNAL') });
    const region = await bar();
    fireEvent.click(within(region).getByText('Cần gọi lại (2)'));
    fireEvent.click(screen.getByRole('button', { name: 'Đã xử lý: Thu Hà' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Chưa cập nhật được. Thử lại.');
    expect(screen.getByText('Thu Hà')).toBeTruthy();
  });
});
