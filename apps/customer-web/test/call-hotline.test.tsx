// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
// S36-03: the hotline button of /khach. The room, the ring and the API are fakes; polls are driven
// by invalidating the query.
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { CallHotline } from '../components/call-hotline';
import { t } from '../lib/i18n';
import { ME_KEY } from '../lib/portal/booking';
import { CALL_KEY } from '../lib/portal/calls';
import { createPortalQueryClient } from '../lib/portal/public';

const media = vi.hoisted(() => ({
  pathname: '/',
  microphone: vi.fn(),
  join: vi.fn(),
  leave: vi.fn(),
  startAudio: vi.fn(async () => undefined),
  stopRing: vi.fn(),
  startRing: vi.fn(),
  on: null as null | {
    connected(): void;
    ended(reason: 'peer' | 'lost' | 'replaced'): void;
    audioBlocked(blocked: boolean): void;
  },
}));
vi.mock('../lib/calls/room', () => ({
  requestMicrophone: media.microphone,
  joinCallRoom: media.join,
}));
vi.mock('../lib/calls/ring', () => ({ startRing: media.startRing }));
vi.mock('next/navigation', () => ({ usePathname: () => media.pathname }));

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const problem = (status: number, code: string) =>
  reply(status, {
    type: 'about:blank',
    title: 'SECRET',
    status,
    code,
    instance: '/x',
    requestId: 't',
  });
const aCall = (over: Record<string, unknown> = {}) => ({
  id: uid(9),
  branchId: uid(1),
  direction: 'inbound',
  status: 'ringing',
  createdAt: '2027-01-02T03:00:00.000Z',
  answeredAt: null,
  ...over,
});
const join = { token: 'fake-token', iceServers: [] };
const branch = (n: number) => ({ id: uid(n), name: `Cơ sở ${n}` });

const server = {
  me: 200,
  branches: [branch(1)],
  current: null as ReturnType<typeof aCall> | null,
  byId: () => reply(200, aCall({ status: 'ended' })),
  start: () => reply(201, { call: aCall(), join }),
  accept: () => reply(200, { call: aCall({ direction: 'outbound', status: 'active' }), join }),
};
let requests: { method: string; path: string; body: string }[] = [];
const posts = (suffix = '') =>
  requests.filter((r) => r.method === 'POST' && r.path.endsWith(suffix));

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
  requests = [];
  Object.assign(server, {
    me: 200,
    branches: [branch(1)],
    current: null,
    byId: () => reply(200, aCall({ status: 'ended' })),
    start: () => reply(201, { call: aCall(), join }),
    accept: () => reply(200, { call: aCall({ direction: 'outbound', status: 'active' }), join }),
  });
  media.pathname = '/';
  media.on = null;
  media.microphone.mockReset().mockResolvedValue(null);
  media.leave.mockReset();
  media.stopRing.mockReset();
  media.startRing.mockReset().mockReturnValue(media.stopRing);
  media.join.mockReset().mockImplementation(async (_join, on) => {
    media.on = on;
    return { leave: media.leave, startAudio: media.startAudio };
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: Request) => {
      const path = new URL(input.url).pathname.replace(/^\/api/, '');
      const body = input.method === 'POST' ? await input.clone().text() : '';
      requests.push({ method: input.method, path, body });
      if (path === '/portal/me')
        return server.me === 200
          ? reply(200, {
              account: { phoneMasked: '09xx xxx 123' },
              customer: { displayName: 'Lan' },
            })
          : problem(server.me, 'PORTAL_SESSION_INVALID');
      if (path === '/portal/public/branches') return reply(200, { branches: server.branches });
      if (server.me !== 200) return problem(401, 'PORTAL_SESSION_INVALID');
      if (path === '/portal/me/calls/current') return reply(200, { call: server.current });
      if (path === '/portal/me/calls') {
        const response = server.start();
        if (response.ok) {
          const started = await response.clone().json();
          server.current = started.join ? started.call : null;
        }
        return response;
      }
      if (path.endsWith('/accept')) {
        const response = server.accept();
        if (response.ok) server.current = aCall({ direction: 'outbound', status: 'active' });
        return response;
      }
      if (path.endsWith('/end')) {
        server.current = null;
        return new Response(null, { status: 204 });
      }
      return server.byId();
    }),
  );
});
afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  const client = createPortalQueryClient();
  const tree = () => (
    <QueryClientProvider client={client}>
      <CallHotline />
    </QueryClientProvider>
  );
  const view = render(tree());
  return {
    view,
    client,
    user: userEvent.setup(),
    rerender: () => view.rerender(tree()),
    poll: () => act(() => client.invalidateQueries({ queryKey: CALL_KEY })),
  };
}
const button = (name: string) => screen.findByRole('button', { name });
const hotline = () => button(t('call.button'));
async function loaded() {
  const found = await hotline();
  await waitFor(() =>
    expect(requests.some((r) => r.path === '/portal/public/branches')).toBe(true),
  );
  return found;
}
async function dial(text = t('call.dialing')) {
  const view = setup();
  await view.user.click(await loaded());
  await screen.findByText(text);
  await waitFor(() => expect(media.on).not.toBeNull());
  return view;
}

it('shows nothing to a guest and never calls the call API', async () => {
  server.me = 401;
  setup();
  await waitFor(() => expect(requests.some((r) => r.path === '/portal/me')).toBe(true));
  await act(async () => {});
  expect(screen.queryByRole('button')).toBeNull();
  expect(requests.filter((r) => r.path.startsWith('/portal/me/calls'))).toEqual([]);
});

it('one branch: asks the microphone, then places the call', async () => {
  media.microphone.mockImplementation(async () => {
    expect(posts()).toEqual([]);
    return null;
  });
  await dial();
  expect(posts().map((r) => [r.path, JSON.parse(r.body)])).toEqual([
    ['/portal/me/calls', { branchId: uid(1) }],
  ]);
  expect(screen.queryByRole('button', { name: t('call.button') })).toBeNull();
});

it('two branches: calls the chosen one', async () => {
  server.branches = [branch(1), branch(2)];
  const { user } = setup();
  await user.click(await loaded());
  await user.click(await screen.findByRole('radio', { name: 'Cơ sở 2' }));
  expect(posts()).toEqual([]);
  await user.click(await button(t('call.start')));
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(JSON.parse(posts()[0]!.body)).toEqual({ branchId: uid(2) });
});

it('two branches: closing the dialog places nothing', async () => {
  server.branches = [branch(1), branch(2)];
  const { user } = setup();
  await user.click(await loaded());
  await user.click(await button(t('call.cancel')));
  expect(screen.queryByRole('radio')).toBeNull();
  expect(posts()).toEqual([]);
});

it('no branch: says so and places nothing', async () => {
  server.branches = [];
  const { user } = setup();
  await user.click(await loaded());
  expect(await screen.findByText(t('call.noBranch'))).toBeTruthy();
  expect(posts()).toEqual([]);
});

it('talks once connected and hangs up', async () => {
  const { user } = await dial();
  act(() => media.on!.connected());
  expect(screen.getByText(t('call.talking'))).toBeTruthy();
  await user.click(await button(t('call.hangUp')));
  await waitFor(() => expect(posts(`/${uid(9)}/end`)).toHaveLength(1));
  expect(media.leave).toHaveBeenCalled();
  expect(await hotline()).toBeTruthy();
});

it('a missed call of my own says nobody answered', async () => {
  server.byId = () => reply(200, aCall({ status: 'missed' }));
  const { poll } = await dial();
  server.current = null;
  await poll();
  expect(await screen.findByText(t('call.noAnswer'))).toBeTruthy();
  expect(media.leave).toHaveBeenCalled();
});

it('a closed call that cannot be read is just ended', async () => {
  server.byId = () => problem(500, 'INTERNAL');
  const { poll } = await dial();
  server.current = null;
  await poll();
  expect(await screen.findByText(t('call.ended'))).toBeTruthy();
});

it.each([
  [429, 'CALL_RATE_LIMITED', 'call.error.rateLimited'],
  [503, 'CALL_UNAVAILABLE', 'call.error.unavailable'],
  [404, 'NOT_FOUND', 'call.error.branchGone'],
] as const)('%i %s shows its own text only', async (status, code, key) => {
  server.start = () => problem(status, code);
  const { user } = setup();
  await user.click(await loaded());
  expect(await screen.findByText(t(key))).toBeTruthy();
  expect(screen.queryByText(/SECRET/)).toBeNull();
  expect(media.join).not.toHaveBeenCalled();
});

it('a full queue: says the spa calls back and joins no room', async () => {
  server.start = () => reply(201, { call: aCall({ status: 'callback' }), join: null });
  const { user } = setup();
  await user.click(await loaded());
  expect(await screen.findByText(t('call.callback'))).toBeTruthy();
  expect(media.join).not.toHaveBeenCalled();
  expect(posts('/end')).toEqual([]);
  await user.click(await button(t('call.close')));
  expect(await hotline()).toBeTruthy();
});

const waiting = () => aCall({ status: 'waiting' });
async function queued() {
  server.start = () => reply(201, { call: waiting(), join });
  return dial(t('call.waiting'));
}
const stateLine = () => screen.getByRole('status').textContent;

it('a queued call says so and joins the room at once', async () => {
  await queued();
  expect(stateLine()).toBe(t('call.waiting'));
  expect(media.join).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('follows the queue: ringing, then waiting again, in the same room', async () => {
  const { poll } = await queued();
  server.current = aCall();
  await poll();
  await waitFor(() => expect(stateLine()).toBe(t('call.dialing')));
  server.current = waiting();
  await poll();
  await waitFor(() => expect(stateLine()).toBe(t('call.waiting')));
  expect(media.join).toHaveBeenCalledTimes(1);
  expect(media.leave).not.toHaveBeenCalled();
});

it('the end of the wait says the spa calls back', async () => {
  server.byId = () => reply(200, aCall({ status: 'callback' }));
  const { poll } = await queued();
  server.current = null;
  await poll();
  expect(await screen.findByText(t('call.callback'))).toBeTruthy();
  expect(media.leave).toHaveBeenCalled();
  expect(posts('/end')).toEqual([]);
});

it('hanging up while waiting ends the call once and leaves the room', async () => {
  const { user } = await queued();
  await user.click(await button(t('call.hangUp')));
  await waitFor(() => expect(posts(`/${uid(9)}/end`)).toHaveLength(1));
  expect(media.leave).toHaveBeenCalled();
  expect(await hotline()).toBeTruthy();
  expect(posts('/end')).toHaveLength(1);
});

it('a waiting call of my own after a reload can only be hung up', async () => {
  server.current = waiting();
  setup();
  expect(await button(t('call.hangUp'))).toBeTruthy();
  expect(stateLine()).toBe(t('call.waiting'));
  expect(screen.queryByRole('button', { name: t('call.rejoin') })).toBeNull();
  expect(media.startRing).not.toHaveBeenCalled();
});

it('a denied microphone places nothing', async () => {
  media.microphone.mockResolvedValue('denied');
  const { user } = setup();
  await user.click(await loaded());
  expect(await screen.findByText(t('call.mic.denied'))).toBeTruthy();
  expect(posts()).toEqual([]);
});

it('a denied microphone answers nothing', async () => {
  media.microphone.mockResolvedValue('denied');
  server.current = aCall({ direction: 'outbound' });
  const { user } = setup();
  await user.click(await button(t('call.accept')));
  expect(await screen.findByText(t('call.mic.denied'))).toBeTruthy();
  expect(posts()).toEqual([]);
});

it('rings for the spa and answers', async () => {
  server.current = aCall({ direction: 'outbound' });
  const { user } = setup();
  expect(await screen.findByText(t('call.incoming'))).toBeTruthy();
  expect(media.startRing).toHaveBeenCalledTimes(1);
  await user.click(await button(t('call.accept')));
  await waitFor(() => expect(posts(`/${uid(9)}/accept`)).toHaveLength(1));
  await waitFor(() => expect(media.join).toHaveBeenCalled());
  expect(media.stopRing).toHaveBeenCalled();
});

it('declines and stops ringing', async () => {
  server.current = aCall({ direction: 'outbound' });
  const { user } = setup();
  await user.click(await button(t('call.decline')));
  await waitFor(() => expect(posts(`/${uid(9)}/end`)).toHaveLength(1));
  expect(media.stopRing).toHaveBeenCalled();
  expect(await hotline()).toBeTruthy();
});

it('says the call no longer rings', async () => {
  server.current = aCall({ direction: 'outbound' });
  server.accept = () => problem(409, 'CALL_NOT_RINGING');
  const { user } = setup();
  await user.click(await button(t('call.accept')));
  expect(await screen.findByText(t('call.error.notRinging'))).toBeTruthy();
  expect(posts('/end')).toEqual([]);
});

it('hanging up while the room is still joining leaves it', async () => {
  let finish = () => {};
  media.join.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ leave: media.leave, startAudio: media.startAudio });
      }),
  );
  const { user } = setup();
  await user.click(await loaded());
  await waitFor(() => expect(media.join).toHaveBeenCalled());
  await user.click(await button(t('call.hangUp')));
  await act(async () => finish());
  expect(media.leave).toHaveBeenCalled();
});

it('a failed join ends the call', async () => {
  media.join.mockRejectedValue(new Error('no media'));
  const { user } = setup();
  await user.click(await loaded());
  expect(await screen.findByText(t('call.error.connect'))).toBeTruthy();
  await waitFor(() => expect(posts('/end')).toHaveLength(1));
});

it('taken over by another device: leaves without ending', async () => {
  await dial();
  act(() => media.on!.ended('replaced'));
  expect(media.leave).toHaveBeenCalled();
  expect(posts('/end')).toEqual([]);
});

it.each(['peer', 'lost'] as const)('%s leaves and ends the call', async (reason) => {
  await dial();
  act(() => media.on!.ended(reason));
  expect(media.leave).toHaveBeenCalled();
  await waitFor(() => expect(posts('/end')).toHaveLength(1));
});

it('offers to rejoin an active call after a reload', async () => {
  server.current = aCall({ status: 'active' });
  const { user } = setup();
  await user.click(await button(t('call.rejoin')));
  await waitFor(() => expect(posts('/accept')).toHaveLength(1));
});

it('a ringing call of my own after a reload can only be hung up', async () => {
  server.current = aCall();
  setup();
  expect(await button(t('call.hangUp'))).toBeTruthy();
  expect(screen.queryByRole('button', { name: t('call.rejoin') })).toBeNull();
  expect(media.startRing).not.toHaveBeenCalled();
});

it('a 401 while polling removes the button and leaves the room', async () => {
  const { poll } = await dial();
  server.me = 401;
  await poll();
  await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
  expect(screen.queryByRole('button')).toBeNull();
  expect(media.leave).toHaveBeenCalled();
});

it('signing out (queries removed, page changed) leaves the room', async () => {
  const { client, rerender } = await dial();
  server.me = 401;
  media.pathname = '/dang-nhap';
  act(() => client.removeQueries({ queryKey: ME_KEY }));
  rerender();
  await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
  expect(media.leave).toHaveBeenCalled();
});

// CALL_RING_SECONDS plus the 10 s margin of the box.
const DEADLINE_MS = 40_000;
// CALL_WAIT_SECONDS on top of that.
const WAIT_DEADLINE_MS = 340_000;
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const fakeTime = () => vi.useFakeTimers({ shouldAdvanceTime: true });
const reads = () => requests.filter((r) => r.path === '/portal/me/calls/current').length;

it('keeps polling in a hidden tab while a call is open', async () => {
  fakeTime();
  await dial();
  focusManager.setFocused(false);
  const before = reads();
  await wait(6_000);
  expect(reads()).toBeGreaterThan(before + 1);
});

it('a call of my own never connected is hung up with no answer', async () => {
  fakeTime();
  await dial();
  await wait(DEADLINE_MS);
  expect(await screen.findByText(t('call.noAnswer'))).toBeTruthy();
  expect(media.leave).toHaveBeenCalled();
  await waitFor(() => expect(posts('/end')).toHaveLength(1));
});

it('an accepted call never connected is hung up with a connection error', async () => {
  fakeTime();
  server.current = aCall({ direction: 'outbound' });
  const { user } = setup();
  await user.click(await button(t('call.accept')));
  await waitFor(() => expect(media.join).toHaveBeenCalled());
  await wait(DEADLINE_MS);
  expect(await screen.findByText(t('call.error.connect'))).toBeTruthy();
  await waitFor(() => expect(posts('/end')).toHaveLength(1));
});

it('a connected call has no deadline', async () => {
  fakeTime();
  await dial();
  act(() => media.on!.connected());
  await wait(DEADLINE_MS * 2);
  expect(posts('/end')).toEqual([]);
});

it('a waiting call outlives the ringing deadline', async () => {
  fakeTime();
  await queued();
  await wait(DEADLINE_MS * 2);
  expect(stateLine()).toBe(t('call.waiting'));
  expect(media.leave).not.toHaveBeenCalled();
  expect(posts('/end')).toEqual([]);
});

it('a call that leaves the queue gets the whole ringing deadline', async () => {
  fakeTime();
  const { poll } = await queued();
  await wait(DEADLINE_MS * 2);
  server.current = aCall();
  await poll();
  await waitFor(() => expect(stateLine()).toBe(t('call.dialing')));
  await wait(DEADLINE_MS - 5_000);
  expect(posts('/end')).toEqual([]);
  await wait(5_000);
  expect(await screen.findByText(t('call.noAnswer'))).toBeTruthy();
  await waitFor(() => expect(posts('/end')).toHaveLength(1));
});

it('a wait the server never closes is given up in the end', async () => {
  fakeTime();
  await queued();
  await wait(WAIT_DEADLINE_MS - 5_000);
  expect(posts('/end')).toEqual([]);
  await wait(5_000);
  expect(await screen.findByText(t('call.noAnswer'))).toBeTruthy();
  expect(media.leave).toHaveBeenCalled();
  await waitFor(() => expect(posts('/end')).toHaveLength(1));
});

it('connected while the last poll still says waiting: talks, with no deadline', async () => {
  fakeTime();
  await queued();
  act(() => media.on!.connected());
  expect(stateLine()).toBe(t('call.talking'));
  await wait(WAIT_DEADLINE_MS + DEADLINE_MS);
  expect(stateLine()).toBe(t('call.talking'));
  expect(posts('/end')).toEqual([]);
});

it('the incoming ring stops after the deadline even if the call stays open', async () => {
  fakeTime();
  server.current = aCall({ direction: 'outbound' });
  setup();
  expect(await screen.findByText(t('call.incoming'))).toBeTruthy();
  await wait(DEADLINE_MS);
  expect(screen.queryByText(t('call.incoming'))).toBeNull();
  expect(media.stopRing).toHaveBeenCalled();
  expect(posts()).toEqual([]);
});

it.each(['hang up', 'unmount'])('%s while joining aborts the join', async (how) => {
  media.join.mockImplementation(() => new Promise(() => undefined));
  const { user, view } = setup();
  await user.click(await loaded());
  await waitFor(() => expect(media.join).toHaveBeenCalled());
  const signal = media.join.mock.calls[0]![2] as AbortSignal;
  expect(signal.aborted).toBe(false);
  if (how === 'unmount') view.unmount();
  else await user.click(await button(t('call.hangUp')));
  expect(signal.aborted).toBe(true);
});
