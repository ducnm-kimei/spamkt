// @vitest-environment jsdom
// S36-03; invariants 2, 7: the staff call dock. The media room and the ring tone are stubs; polls
// are driven by invalidating the query.
import { REALTIME_EVENTS } from '@spamkt/shared';
import { focusManager, QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallDock } from '../components/calls/call-dock';
import type { Me } from '../lib/auth/use-me';
import { requestCall, requestCallBack } from '../lib/calls/events';
import { scopedQueryKey } from '../lib/query-keys';
import { json, mockApi, problem, renderScreen, uid } from './helpers/api-harness';

const media = vi.hoisted(() => ({
  requestMicrophone: vi.fn(),
  joinCallRoom: vi.fn(),
  startRing: vi.fn(),
  stopRing: vi.fn(),
}));
vi.mock('../lib/calls/room', () => ({
  requestMicrophone: media.requestMicrophone,
  joinCallRoom: media.joinCallRoom,
}));
vi.mock('../lib/calls/ring', () => ({ startRing: media.startRing }));

const realtime = vi.hoisted(() => ({ handlers: new Map<string, () => void>() }));
vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeEvent: (event: string, handler: () => void) => {
    realtime.handlers.set(event, handler);
  },
  useRealtimeSync: () => undefined,
}));

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const ME_ID = uid(1);
const TENANT_ID = uid(5);
const CALLS_KEY = scopedQueryKey({ tenantId: TENANT_ID, userId: ME_ID, branchId: null }, 'calls');
// CALL_RING_SECONDS plus the 10 s margin of the dock.
const DEADLINE_MS = 40_000;
const meWith = (permissions: Record<string, unknown>) =>
  ({ user: { id: ME_ID }, permissions }) as unknown as Me;
const me = meWith({ 'call.answer': ALL });

const callOf = (over: Record<string, unknown> = {}) => ({
  id: uid(90),
  branchId: uid(2),
  direction: 'inbound',
  status: 'ringing',
  createdAt: '2027-01-02T02:00:00.000Z',
  answeredAt: null,
  staffUserId: null,
  customerId: uid(70),
  customerName: 'Thu Hà',
  customerCode: 'KH1',
  ...over,
});
const outbound = callOf({ direction: 'outbound', staffUserId: ME_ID });
const join = { token: 'fake-token', iceServers: [] };

type RoomEvents = {
  connected(): void;
  ended(reason: 'peer' | 'lost' | 'replaced'): void;
  audioBlocked(blocked: boolean): void;
};
const room = { leave: vi.fn(), startAudio: vi.fn(async () => undefined) };
let events: RoomEvents;

beforeEach(() => {
  vi.clearAllMocks();
  realtime.handlers.clear();
  media.requestMicrophone.mockResolvedValue(null);
  media.startRing.mockReturnValue(media.stopRing);
  media.joinCallRoom.mockImplementation(async (_join: unknown, on: RoomEvents) => {
    events = on;
    return room;
  });
});
afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

interface Server {
  list: ReturnType<typeof callOf>[];
  waiting?: number;
  callbacks?: ReturnType<typeof callOf>[];
  callBack?: () => Response;
  /** Holds back the answer to the first read of the list. */
  firstList?: Promise<Response>;
  accept?: () => Response;
  place?: () => Response;
}
function setup(server: Server, viewer: Me = me) {
  const calls = mockApi((c) => {
    if (c.method === 'GET' && c.path === '/calls') {
      if (server.firstList) {
        const held = server.firstList;
        delete server.firstList;
        return held;
      }
      return json({
        enabled: true,
        calls: server.list,
        onDutyUntil: null,
        waiting: server.waiting ?? 0,
        callbacks: server.callbacks ?? [],
      });
    }
    if (c.method === 'POST' && c.path === '/calls') {
      if (server.place) return server.place();
      server.list = [outbound];
      return json({ call: outbound, join }, 201);
    }
    if (c.path.endsWith('/callback')) {
      if (server.callBack) return server.callBack();
      server.list = [outbound];
      return json({ call: outbound, join }, 201);
    }
    if (c.path.endsWith('/accept')) {
      if (server.accept) return server.accept();
      const call = callOf({ status: 'active', staffUserId: ME_ID });
      server.list = [call];
      return json({ call, join });
    }
    return undefined;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = renderScreen(<CallDock me={viewer} tenantId={TENANT_ID} />, client);
  const poll = () => act(() => client.invalidateQueries({ queryKey: CALLS_KEY }));
  const posts = () => calls.filter((c) => c.method === 'POST').map((c) => c.path);
  const reads = () => calls.filter((c) => c.method === 'GET' && c.path === '/calls').length;
  return { view, client, calls, poll, posts, reads };
}
const button = (name: string) => screen.getByRole('button', { name });
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
const ACCEPT = `/calls/${uid(90)}/accept`;
const END = `/calls/${uid(90)}/end`;

describe('call dock: incoming', () => {
  it('shows the name and rings; dismiss hides it locally without a POST', async () => {
    const { posts } = setup({ list: [callOf()] });
    expect(await screen.findByText('Thu Hà')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('Khách đang gọi');
    expect(media.startRing).toHaveBeenCalledTimes(1);
    await press('Bỏ qua');
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Cuộc gọi' })).toBeNull());
    expect(media.stopRing).toHaveBeenCalled();
    expect(posts()).toEqual([]);
  });

  it('accept asks for the microphone, then posts, joins and talks; hang up ends', async () => {
    const { posts } = setup({ list: [callOf()] });
    await press('Nghe');
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    expect(media.requestMicrophone).toHaveBeenCalled();
    expect(posts()).toEqual([ACCEPT]);
    act(() => events.connected());
    expect(await screen.findByText('Đang nói chuyện')).toBeTruthy();
    await press('Tắt máy');
    await waitFor(() => expect(posts()).toEqual([ACCEPT, END]));
    expect(room.leave).toHaveBeenCalled();
  });

  it('the ringing call taken by someone else disappears and stops ringing', async () => {
    const server: Server = { list: [callOf()] };
    const { poll } = setup(server);
    await screen.findByText('Thu Hà');
    server.list = [];
    await poll();
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Cuộc gọi' })).toBeNull());
    expect(media.stopRing).toHaveBeenCalled();
  });

  // The server puts a call back in the queue and rings it again under the same id (promoteCalls).
  it.each([
    ['gone from the list', []],
    ['waiting', [callOf({ status: 'waiting' })]],
  ])('a dismissed call that was %s rings again', async (_how, between) => {
    const server: Server = { list: [callOf()] };
    const { client, poll } = setup(server);
    await press('Bỏ qua');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Nghe' })).toBeNull());
    await poll();
    expect(screen.queryByRole('button', { name: 'Nghe' })).toBeNull();
    expect(media.startRing).toHaveBeenCalledTimes(1);
    server.list = between;
    await poll();
    await waitFor(() => expect(client.getQueryData(CALLS_KEY)).toMatchObject({ calls: between }));
    server.list = [callOf()];
    await poll();
    expect(await screen.findByRole('button', { name: 'Nghe' })).toBeTruthy();
    expect(button('Bỏ qua')).toBeTruthy();
    expect(media.startRing).toHaveBeenCalledTimes(2);
  });

  it('accept refused with CALL_NOT_RINGING says so and does not join', async () => {
    setup({ list: [callOf()], accept: () => problem(409, 'CALL_NOT_RINGING') });
    await press('Nghe');
    expect(await screen.findByText('Cuộc gọi không còn đổ chuông.')).toBeTruthy();
    expect(media.joinCallRoom).not.toHaveBeenCalled();
  });

  it('a denied microphone makes no POST at all', async () => {
    media.requestMicrophone.mockResolvedValue('denied');
    const { posts } = setup({ list: [callOf()] });
    await press('Nghe');
    expect(await screen.findByText(/Bạn đã chặn micro/)).toBeTruthy();
    expect(posts()).toEqual([]);
  });
});

describe('call dock: outgoing', () => {
  it.each([
    [503, 'CALL_UNAVAILABLE', 'Chưa dùng được gọi thoại. Thử lại sau.'],
    [409, 'CALL_BUSY', 'Khách đang trong một cuộc gọi khác.'],
    [409, 'CALL_CUSTOMER_UNREACHABLE', 'Khách này chưa nhận được cuộc gọi trong ứng dụng.'],
    [404, 'NOT_FOUND', 'Không gọi được khách ở hội thoại hoặc cơ sở này.'],
  ])('place %i %s shows its message and does not join', async (status, code, text) => {
    const { reads } = setup({ list: [], place: () => problem(status, code) });
    await waitFor(() => expect(reads()).toBe(1));
    act(() => requestCall(uid(60)));
    expect(await screen.findByText(text)).toBeTruthy();
    expect(media.joinCallRoom).not.toHaveBeenCalled();
  });

  it('a denied microphone makes no POST', async () => {
    media.requestMicrophone.mockResolvedValue('denied');
    const { posts, reads } = setup({ list: [] });
    await waitFor(() => expect(reads()).toBe(1));
    act(() => requestCall(uid(60)));
    expect(await screen.findByText(/Bạn đã chặn micro/)).toBeTruthy();
    expect(posts()).toEqual([]);
  });

  it('gone from the list before connecting: no answer, and the room is left', async () => {
    const server: Server = { list: [] };
    const { poll, reads, calls } = setup(server);
    await waitFor(() => expect(reads()).toBe(1));
    act(() => requestCall(uid(60)));
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ conversationId: uid(60) });
    server.list = [];
    await poll();
    expect(await screen.findByText('Khách không nghe máy.')).toBeTruthy();
    expect(room.leave).toHaveBeenCalled();
  });

  it('hang up while joining: the room that arrives later is left at once', async () => {
    let arrive: (value: typeof room) => void = () => undefined;
    media.joinCallRoom.mockImplementation(
      () => new Promise<typeof room>((resolve) => (arrive = resolve)),
    );
    const { posts, reads } = setup({ list: [] });
    await waitFor(() => expect(reads()).toBe(1));
    act(() => requestCall(uid(60)));
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    await press('Tắt máy');
    await waitFor(() => expect(posts()).toEqual(['/calls', END]));
    await act(async () => arrive(room));
    expect(room.leave).toHaveBeenCalled();
  });

  it('a replaced session leaves without ending the call', async () => {
    const { posts, reads } = setup({ list: [] });
    await waitFor(() => expect(reads()).toBe(1));
    act(() => requestCall(uid(60)));
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    await waitFor(() => expect(button('Tắt máy')).toBeTruthy());
    act(() => events.ended('replaced'));
    await waitFor(() => expect(room.leave).toHaveBeenCalled());
    expect(posts()).toEqual(['/calls']);
  });
});

describe('call dock: callback', () => {
  const CALL_BACK = `/calls/${uid(91)}/callback`;

  it('asks for the microphone, posts the callback and joins', async () => {
    const { posts, reads } = setup({ list: [] });
    await waitFor(() => expect(reads()).toBe(1));
    act(() => requestCallBack(uid(91)));
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    expect(media.requestMicrophone).toHaveBeenCalledTimes(1);
    expect(posts()).toEqual([CALL_BACK]);
    expect(await screen.findByText('Đang gọi…')).toBeTruthy();
  });

  it('a denied microphone makes no POST', async () => {
    media.requestMicrophone.mockResolvedValue('denied');
    const { posts, reads } = setup({ list: [] });
    await waitFor(() => expect(reads()).toBe(1));
    act(() => requestCallBack(uid(91)));
    expect(await screen.findByText(/Bạn đã chặn micro/)).toBeTruthy();
    expect(posts()).toEqual([]);
  });

  it('refused with CALL_STAFF_BUSY says so and does not join', async () => {
    const { reads } = setup({ list: [], callBack: () => problem(409, 'CALL_STAFF_BUSY') });
    await waitFor(() => expect(reads()).toBe(1));
    act(() => requestCallBack(uid(91)));
    expect(await screen.findByText('Bạn đang ở trong một cuộc gọi khác.')).toBeTruthy();
    expect(media.joinCallRoom).not.toHaveBeenCalled();
  });
});

describe('call dock: visibility', () => {
  it('own active call after a reload offers rejoin', async () => {
    const { posts } = setup({ list: [callOf({ status: 'active', staffUserId: ME_ID })] });
    await press('Vào lại cuộc gọi');
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    expect(posts()).toEqual([ACCEPT]);
  });

  const ownSince = (minutes: number) =>
    callOf({
      id: uid(92),
      status: 'active',
      staffUserId: ME_ID,
      customerName: 'Lan Anh',
      answeredAt: new Date(Date.now() - minutes * 60_000).toISOString(),
    });

  it('an own call left open for over an hour does not hide a ringing one', async () => {
    const { posts } = setup({ list: [ownSince(61), callOf()] });
    expect(await screen.findByText('Thu Hà')).toBeTruthy();
    expect(media.startRing).toHaveBeenCalledTimes(1);
    await press('Nghe');
    await waitFor(() => expect(posts()).toEqual([ACCEPT]));
  });

  it('a recent own call hides a ringing one, also behind a stale own call', async () => {
    setup({ list: [ownSince(61), { ...ownSince(5), customerName: 'Mai' }, callOf()] });
    expect(await screen.findByText('Mai')).toBeTruthy();
    expect(button('Vào lại cuộc gọi')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Nghe' })).toBeNull();
    expect(media.startRing).not.toHaveBeenCalled();
  });

  it('a stale own call alone still offers rejoin', async () => {
    setup({ list: [ownSince(61)] });
    expect(await screen.findByText('Lan Anh')).toBeTruthy();
    expect(button('Vào lại cuộc gọi')).toBeTruthy();
  });

  it('a stale call this tab holds still hides a ringing one', async () => {
    const stale = { ...ownSince(61), id: uid(90) };
    const server: Server = { list: [stale], accept: () => json({ call: stale, join }) };
    const { client, poll } = setup(server);
    await press('Vào lại cuộc gọi');
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    server.list = [stale, callOf({ id: uid(93) })];
    await poll();
    await waitFor(() =>
      expect(client.getQueryData(CALLS_KEY)).toMatchObject({ calls: server.list }),
    );
    expect(screen.queryByRole('button', { name: 'Nghe' })).toBeNull();
    expect(media.startRing).not.toHaveBeenCalled();
  });

  it('without call.answer: no read, nothing rendered', async () => {
    const { reads } = setup({ list: [callOf()] }, meWith({}));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads()).toBe(0);
    expect(screen.queryByRole('region', { name: 'Cuộc gọi' })).toBeNull();
  });

  it('an empty list renders no region, status or alert', async () => {
    const { reads } = setup({ list: [] });
    await waitFor(() => expect(reads()).toBe(1));
    expect(screen.queryByRole('region', { name: 'Cuộc gọi' })).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('call.changed reads the list again', async () => {
    const { reads } = setup({ list: [] });
    await waitFor(() => expect(reads()).toBe(1));
    act(() => realtime.handlers.get(REALTIME_EVENTS.callChanged)?.());
    await waitFor(() => expect(reads()).toBe(2));
  });
});

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const fakeTime = () => vi.useFakeTimers({ shouldAdvanceTime: true });

describe('call dock: hidden tab and deadline', () => {
  it('keeps polling in a hidden tab while a call is open', async () => {
    fakeTime();
    const { reads } = setup({ list: [callOf()] });
    await screen.findByText('Thu Hà');
    focusManager.setFocused(false);
    const before = reads();
    await wait(10_000);
    expect(reads()).toBeGreaterThan(before + 1);
  });

  it('an outgoing call never connected is hung up with no answer', async () => {
    fakeTime();
    const { posts, reads } = setup({ list: [] });
    await waitFor(() => expect(reads()).toBe(1));
    act(() => requestCall(uid(60)));
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    await wait(DEADLINE_MS);
    expect(await screen.findByText('Khách không nghe máy.')).toBeTruthy();
    expect(room.leave).toHaveBeenCalled();
    expect(posts()).toEqual(['/calls', END]);
  });

  it('an accepted call never connected is hung up with a connection error', async () => {
    fakeTime();
    const { posts } = setup({ list: [callOf()] });
    await press('Nghe');
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    await wait(DEADLINE_MS);
    await waitFor(() => expect(posts()).toEqual([ACCEPT, END]));
    expect(screen.getByRole('alert').textContent).toMatch(/kết nối/);
  });

  it('a connected call has no deadline', async () => {
    fakeTime();
    const { posts } = setup({ list: [callOf()] });
    await press('Nghe');
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    act(() => events.connected());
    await wait(DEADLINE_MS * 2);
    expect(posts()).toEqual([ACCEPT]);
  });

  it('the incoming ring stops after the deadline even if the list never changes', async () => {
    fakeTime();
    const { posts } = setup({ list: [callOf()] });
    await screen.findByText('Thu Hà');
    await wait(DEADLINE_MS);
    expect(screen.queryByRole('region', { name: 'Cuộc gọi' })).toBeNull();
    expect(media.stopRing).toHaveBeenCalled();
    expect(posts()).toEqual([]);
  });
});

describe('call dock: dropped while joining', () => {
  const pending = () => {
    media.joinCallRoom.mockImplementation(() => new Promise(() => undefined));
    return () => media.joinCallRoom.mock.calls[0]![2] as AbortSignal;
  };

  it.each(['hang up', 'unmount'])('%s aborts the join', async (how) => {
    const signal = pending();
    const { view } = setup({ list: [callOf()] });
    await press('Nghe');
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    expect(signal().aborted).toBe(false);
    if (how === 'unmount') view.unmount();
    else await press('Tắt máy');
    expect(signal().aborted).toBe(true);
  });
});

describe('call dock: cache', () => {
  it('keeps the calls under the tenant and user of the session', async () => {
    const { client } = setup({ list: [callOf()] });
    await screen.findByText('Thu Hà');
    expect(client.getQueryData(CALLS_KEY)).toBeTruthy();
    expect(client.getQueryData(['calls'])).toBeUndefined();
  });

  it('placing a call keeps the waiting count and the callbacks', async () => {
    const callbacks = [callOf({ id: uid(91), status: 'callback' })];
    const { client, reads } = setup({ list: [], waiting: 2, callbacks });
    await waitFor(() => expect(client.getQueryData(CALLS_KEY)).toBeTruthy());
    act(() => requestCall(uid(60)));
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    // Not read again yet: this is what the dock itself wrote.
    expect(reads()).toBe(1);
    expect(client.getQueryData(CALLS_KEY)).toEqual({
      enabled: true,
      calls: [outbound],
      onDutyUntil: null,
      waiting: 2,
      callbacks,
    });
  });

  it('a call placed before the first list arrived is held, and the list is read again', async () => {
    const server: Server = { list: [], firstList: new Promise(() => undefined) };
    const { client, reads } = setup(server);
    await waitFor(() => expect(reads()).toBe(1));
    act(() => requestCall(uid(60)));
    await waitFor(() => expect(media.joinCallRoom).toHaveBeenCalled());
    await waitFor(() =>
      expect(client.getQueryData(CALLS_KEY)).toMatchObject({ enabled: true, calls: [outbound] }),
    );
    expect(screen.getByText('Đang gọi…')).toBeTruthy();
    expect(room.leave).not.toHaveBeenCalled();
  });
});
