// @vitest-environment jsdom
// S2-16a: the realtime client. The socket is a fake (vi.mock of lib/realtime/socket); the refresh
// endpoint is a scripted fetch. Nothing leaves the process.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuthSession } from '../lib/auth/auth-provider';
import type { AuthSession } from '../lib/auth/session';
import {
  RealtimeProvider,
  useRealtimeConnected,
  PRESENCE_HEARTBEAT_MS,
  useRealtimeEvent,
  useRealtimePresence,
  useRealtimeSync,
} from '../lib/realtime/realtime-provider';
import { json, mockApi, problem, uid } from './helpers/api-harness';

const fake = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;
  const log: string[] = [];
  class FakeSocket {
    readonly listeners = new Map<string, Listener[]>();
    readonly connect = vi.fn(() => {
      log.push(`connect:${this.n}`);
      return this;
    });
    readonly disconnect = vi.fn(() => {
      log.push(`disconnect:${this.n}`);
      return this;
    });
    connected = false;
    readonly emit = vi.fn();
    readonly off = vi.fn(() => {
      this.listeners.clear();
      return this;
    });
    constructor(
      readonly getToken: () => string | null,
      readonly n: number,
    ) {
      log.push(`open:${n}`);
    }
    on(event: string, listener: Listener) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
      return this;
    }
    fire(event: string, ...args: unknown[]) {
      if (event === 'connect') this.connected = true;
      if (event === 'disconnect' || event === 'connect_error') this.connected = false;
      for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
    }
  }
  const sockets: FakeSocket[] = [];
  return { FakeSocket, sockets, log, random: 0 };
});

vi.mock('@/lib/realtime/socket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/realtime/socket')>()),
  openRealtimeSocket: (getToken: () => string | null) => {
    const socket = new fake.FakeSocket(getToken, fake.sockets.length + 1);
    fake.sockets.push(socket);
    return socket;
  },
  realtimeRandom: () => fake.random,
}));

const refused = (code?: string) =>
  Object.assign(new Error('refused'), code === undefined ? {} : { data: { code } });
const socketAt = (n: number) => {
  const socket = fake.sockets[n - 1];
  if (!socket) throw new Error(`no socket ${n}`);
  return socket;
};

let session: AuthSession;
function Capture() {
  session = useAuthSession();
  return null;
}
function renderProvider(children?: ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <AuthProvider>
        <Capture />
        <RealtimeProvider>{children}</RealtimeProvider>
      </AuthProvider>
    </QueryClientProvider>,
  );
}
const signIn = (token: string) => act(() => session.establish(token));
/** Refresh answers T2, T3, … (or `status` with AUTH_REFRESH_INVALID). Returns the refresh count. */
function scriptRefresh(status = 200) {
  let n = 1;
  const calls = mockApi((call) => {
    if (call.path !== '/auth/refresh') return undefined;
    if (status !== 200) return problem(status, 'AUTH_REFRESH_INVALID');
    n++;
    return json({ accessToken: `T${n}`, tokenType: 'Bearer', expiresIn: 900 });
  });
  return () => calls.filter((call) => call.path === '/auth/refresh').length;
}

beforeEach(() => {
  fake.sockets.length = 0;
  fake.log.length = 0;
  fake.random = 0; // no jitter unless a test sets one
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('RealtimeProvider', () => {
  it('opens one socket once signed in, with the current token in the handshake', () => {
    scriptRefresh();
    renderProvider();
    expect(fake.sockets).toHaveLength(0);
    signIn('T1');
    expect(fake.sockets).toHaveLength(1);
    expect(socketAt(1).connect).toHaveBeenCalledTimes(1);
    expect(socketAt(1).getToken()).toBe('T1');
  });

  it('keeps the socket when an API call refreshes the token (handshake reads it)', async () => {
    scriptRefresh();
    renderProvider();
    signIn('T1');
    await act(() => session.refresh());
    expect(fake.log).toEqual(['open:1', 'connect:1']);
    expect(socketAt(1).getToken()).toBe('T2');
  });

  it('refreshes once on AUTH_TOKEN_EXPIRED, then reconnects with the new token', async () => {
    const refreshes = scriptRefresh();
    renderProvider();
    signIn('T1');
    act(() => socketAt(1).fire('connect_error', refused('AUTH_TOKEN_EXPIRED')));
    await waitFor(() => expect(socketAt(1).connect).toHaveBeenCalledTimes(2));
    expect(refreshes()).toBe(1);
    expect(fake.sockets).toHaveLength(1);
    expect(socketAt(1).getToken()).toBe('T2');

    // Refused again right after a successful refresh: back off, no second refresh.
    act(() => socketAt(1).fire('connect_error', refused('AUTH_UNAUTHENTICATED')));
    expect(refreshes()).toBe(1);
    expect(socketAt(1).connect).toHaveBeenCalledTimes(2);
    // Still no connect (wrong Origin or tenant, say): back off again, never refresh in a loop.
    act(() => socketAt(1).fire('connect_error', refused('AUTH_TOKEN_EXPIRED')));
    expect(refreshes()).toBe(1);
    expect(socketAt(1).connect).toHaveBeenCalledTimes(2);
    // Only after a successful connect may a later expiry refresh again.
    act(() => socketAt(1).fire('connect'));
    act(() => socketAt(1).fire('connect_error', refused('AUTH_TOKEN_EXPIRED')));
    await waitFor(() => expect(socketAt(1).connect).toHaveBeenCalledTimes(3));
    expect(refreshes()).toBe(2);
    expect(socketAt(1).getToken()).toBe('T3');
  });

  it('skips its refresh when an API call refreshed the token during the jitter', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fake.random = 0.5;
    const refreshes = scriptRefresh();
    renderProvider();
    signIn('T1');
    socketAt(1).fire('connect_error', refused('AUTH_TOKEN_EXPIRED'));
    await act(() => session.refresh()); // the API's own refresh: T2
    expect(refreshes()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socketAt(1).connect).toHaveBeenCalledTimes(2);
    expect(socketAt(1).getToken()).toBe('T2');
    expect(refreshes()).toBe(1);
  });

  it('waits 0–2 s of jitter before refreshing (tabs do not race on the cookie)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fake.random = 0.5;
    const refreshes = scriptRefresh();
    renderProvider();
    signIn('T1');
    socketAt(1).fire('connect_error', refused('AUTH_TOKEN_EXPIRED'));
    await vi.advanceTimersByTimeAsync(999);
    expect(refreshes()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(socketAt(1).connect).toHaveBeenCalledTimes(2));
    expect(refreshes()).toBe(1);
  });

  it('follows a login that lands while its refresh is pending', async () => {
    const pending: { release?: () => void } = {};
    mockApi((call) =>
      call.path === '/auth/refresh'
        ? new Promise<Response>((resolve) => {
            pending.release = () => resolve(problem(401, 'AUTH_REFRESH_INVALID'));
          })
        : undefined,
    );
    renderProvider();
    signIn('T1');
    act(() => socketAt(1).fire('connect_error', refused('AUTH_TOKEN_EXPIRED')));
    await waitFor(() => expect(pending.release).toBeDefined());
    signIn('T9');
    expect(fake.log).toEqual(['open:1', 'connect:1', 'disconnect:1', 'open:2', 'connect:2']);
    await act(async () => pending.release?.());
    expect(session.getStatus()).toBe('authenticated');
    expect(fake.sockets).toHaveLength(2);
    expect(socketAt(2).disconnect).not.toHaveBeenCalled();
    expect(socketAt(2).getToken()).toBe('T9');
  });

  it('does not reconnect when the refresh is refused (the session ends)', async () => {
    const refreshes = scriptRefresh(401);
    renderProvider();
    signIn('T1');
    act(() => socketAt(1).fire('connect_error', refused('AUTH_TOKEN_EXPIRED')));
    await waitFor(() => expect(session.getStatus()).toBe('anonymous'));
    expect(refreshes()).toBe(1);
    expect(socketAt(1).connect).toHaveBeenCalledTimes(1);
    expect(socketAt(1).disconnect).toHaveBeenCalled();
    expect(fake.sockets).toHaveLength(1);
  });

  it('backs off 5 s, 10 s, 20 s, 40 s, then 60 s at most on SERVICE_UNAVAILABLE', () => {
    vi.useFakeTimers();
    scriptRefresh();
    renderProvider();
    signIn('T1');
    const socket = socketAt(1);
    for (const delay of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
      const before = socket.connect.mock.calls.length;
      socket.fire('connect_error', refused('SERVICE_UNAVAILABLE'));
      vi.advanceTimersByTime(delay - 1);
      expect(socket.connect).toHaveBeenCalledTimes(before);
      vi.advanceTimersByTime(1);
      expect(socket.connect).toHaveBeenCalledTimes(before + 1);
    }
    // A network failure (no code) waits too; a successful connect resets the delay.
    socket.fire('connect');
    socket.fire('connect_error', refused());
    vi.advanceTimersByTime(4_999);
    expect(socket.connect).toHaveBeenCalledTimes(7);
    vi.advanceTimersByTime(1);
    expect(socket.connect).toHaveBeenCalledTimes(8);
  });

  it('clears a pending retry on unmount', () => {
    vi.useFakeTimers();
    scriptRefresh();
    const view = renderProvider();
    signIn('T1');
    socketAt(1).fire('connect_error', refused('REALTIME_TOO_MANY_CONNECTIONS'));
    view.unmount();
    vi.advanceTimersByTime(120_000);
    expect(socketAt(1).connect).toHaveBeenCalledTimes(1);
    expect(socketAt(1).disconnect).toHaveBeenCalled();
  });

  it('closes the old socket before opening one for a new identity, and on end()', () => {
    scriptRefresh();
    renderProvider();
    signIn('T1');
    signIn('T2');
    expect(fake.log).toEqual(['open:1', 'connect:1', 'disconnect:1', 'open:2', 'connect:2']);
    expect(socketAt(2).getToken()).toBe('T2');
    act(() => session.end());
    expect(socketAt(2).disconnect).toHaveBeenCalled();
    expect(fake.sockets).toHaveLength(2);
  });

  it('reconnects after 0.5–3 s of jitter when the server cuts it, no refresh', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fake.random = 0.5; // 1750 ms here, then 1000 ms before a refresh
    const refreshes = scriptRefresh();
    renderProvider();
    signIn('T1');
    const socket = socketAt(1);
    socket.fire('disconnect', 'io server disconnect');
    vi.advanceTimersByTime(1_749);
    expect(socket.connect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(socket.connect).toHaveBeenCalledTimes(2);
    expect(refreshes()).toBe(0);
    // The handshake refuses the (revoked or expired) token: only now refresh, after jitter.
    socket.fire('connect_error', refused('AUTH_UNAUTHENTICATED'));
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(socket.connect).toHaveBeenCalledTimes(3));
    expect(refreshes()).toBe(1);
    // Any other reason: Socket.IO reconnects by itself.
    socket.fire('disconnect', 'transport close');
    vi.advanceTimersByTime(10_000);
    expect(socket.connect).toHaveBeenCalledTimes(3);
  });
});

describe('useRealtimeEvent / useRealtimeSync', () => {
  const health = {
    channelAccountId: uid(10),
    sessionState: 'qr_required',
    statusReason: null,
    statusChangedAt: '2026-11-06T03:00:00.000Z',
  };
  const message = {
    conversationId: uid(11),
    messageId: uid(12),
    sentAt: '2026-11-06T03:00:00.000Z',
    direction: 'inbound',
    origin: 'customer',
    contentKind: 'text',
  };

  function Hooks({ onHealth, onSync }: { onHealth: (p: unknown) => void; onSync: () => void }) {
    useRealtimeEvent('channel.health_changed', onHealth);
    useRealtimeSync(['channel.health_changed'], onSync);
    return null;
  }

  it('passes valid payloads and drops invalid ones', () => {
    scriptRefresh();
    const onHealth = vi.fn();
    renderProvider(<Hooks onHealth={onHealth} onSync={() => {}} />);
    signIn('T1');
    const socket = socketAt(1);
    act(() => socket.fire('channel.health_changed', health));
    expect(onHealth).toHaveBeenCalledWith(health);
    act(() => socket.fire('channel.health_changed', { ...health, displayName: 'Zalo Q1' }));
    act(() => socket.fire('channel.health_changed', { ...health, sessionState: 'sleeping' }));
    expect(onHealth).toHaveBeenCalledTimes(1);
  });

  it('syncs on a listed event, on resync and on every connect, the first included', () => {
    scriptRefresh();
    const onSync = vi.fn();
    renderProvider(<Hooks onHealth={() => {}} onSync={onSync} />);
    signIn('T1');
    const socket = socketAt(1);
    act(() => socket.fire('connect'));
    expect(onSync).toHaveBeenCalledTimes(1);
    act(() => socket.fire('message.received', message));
    expect(onSync).toHaveBeenCalledTimes(1);
    act(() => socket.fire('channel.health_changed', health));
    expect(onSync).toHaveBeenCalledTimes(2);
    act(() => socket.fire('realtime.resync', {}));
    expect(onSync).toHaveBeenCalledTimes(3);
    act(() => socket.fire('connect'));
    expect(onSync).toHaveBeenCalledTimes(4);
  });

  it('is a no-op outside a provider', () => {
    expect(() => render(<Hooks onHealth={() => {}} onSync={() => {}} />)).not.toThrow();
  });
});

describe('useRealtimeConnected (S2-17e)', () => {
  function Probe() {
    return <p data-testid="connected">{String(useRealtimeConnected())}</p>;
  }
  const shown = (view: ReturnType<typeof render>) => view.getByTestId('connected').textContent;

  it('is false until connect, true after it, false after a disconnect and after teardown', () => {
    scriptRefresh();
    const view = renderProvider(<Probe />);
    expect(shown(view)).toBe('false');
    signIn('T1');
    expect(shown(view)).toBe('false');
    act(() => socketAt(1).fire('connect'));
    expect(shown(view)).toBe('true');
    act(() => socketAt(1).fire('disconnect', 'transport close'));
    expect(shown(view)).toBe('false');
    act(() => socketAt(1).fire('connect'));
    expect(shown(view)).toBe('true');
    act(() => socketAt(1).fire('connect_error', refused()));
    expect(shown(view)).toBe('false');
    act(() => socketAt(1).fire('connect'));
    expect(shown(view)).toBe('true');
    act(() => session.end());
    expect(shown(view)).toBe('false');
  });

  it('is true outside a provider', () => {
    const view = render(<Probe />);
    expect(shown(view)).toBe('true');
  });
});

describe('useRealtimePresence (S3-19b)', () => {
  const A = uid(20);
  const B = uid(21);
  const PRESENCE = 'push.presence';
  let setId: (value: string | null) => void = () => {};
  let setShown: (value: boolean) => void = () => {};
  function Inner({ initial }: { initial: string | null }) {
    const [id, set] = useState<string | null>(initial);
    setId = set;
    useRealtimePresence(id);
    return null;
  }
  // The screen can leave (hook unmount) while the provider stays.
  function Presence({ initial }: { initial: string | null }) {
    const [shown, set] = useState(true);
    setShown = set;
    return shown ? <Inner initial={initial} /> : null;
  }
  const emits = (n = 1) => socketAt(n).emit.mock.calls.filter(([event]) => event === PRESENCE);

  it('emits the open conversation once when already connected', () => {
    scriptRefresh();
    renderProvider(<Presence initial={null} />);
    signIn('T1');
    act(() => socketAt(1).fire('connect'));
    expect(emits()).toHaveLength(0);
    act(() => setId(A));
    expect(emits()).toEqual([[PRESENCE, { conversationId: A }]]);
  });

  it('emits nothing before connect, then the current value on connect', () => {
    scriptRefresh();
    renderProvider(<Presence initial={A} />);
    signIn('T1');
    expect(emits()).toHaveLength(0);
    act(() => socketAt(1).fire('connect'));
    expect(emits()).toEqual([[PRESENCE, { conversationId: A }]]);
  });

  it('emits the new id on a change, and null on unmount', () => {
    scriptRefresh();
    renderProvider(<Presence initial={A} />);
    signIn('T1');
    act(() => socketAt(1).fire('connect'));
    act(() => setId(B));
    act(() => setShown(false));
    expect(emits().map(([, payload]) => payload)).toEqual([
      { conversationId: A },
      { conversationId: B },
      { conversationId: null },
    ]);
  });

  it('repeats every 25 s while open and stops once back to null', () => {
    vi.useFakeTimers();
    scriptRefresh();
    renderProvider(<Presence initial={A} />);
    signIn('T1');
    act(() => socketAt(1).fire('connect'));
    expect(PRESENCE_HEARTBEAT_MS).toBe(25_000);
    vi.advanceTimersByTime(24_999);
    expect(emits()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(emits()).toHaveLength(2);
    expect(emits()[1]).toEqual([PRESENCE, { conversationId: A }]);
    act(() => setId(null));
    const sent = emits().length; // the null itself
    vi.advanceTimersByTime(60_000);
    expect(emits()).toHaveLength(sent);
  });

  it('does not heartbeat while disconnected', () => {
    vi.useFakeTimers();
    scriptRefresh();
    renderProvider(<Presence initial={A} />);
    signIn('T1');
    act(() => socketAt(1).fire('connect'));
    act(() => socketAt(1).fire('disconnect', 'transport close'));
    vi.advanceTimersByTime(60_000);
    expect(emits()).toHaveLength(1);
  });

  it('stops the old identity interval; the new socket sends only a live value', () => {
    vi.useFakeTimers();
    scriptRefresh();
    renderProvider(<Presence initial={A} />);
    signIn('T1');
    act(() => socketAt(1).fire('connect'));
    act(() => setShown(false));
    signIn('T2');
    act(() => socketAt(2).fire('connect'));
    vi.advanceTimersByTime(60_000);
    expect(emits(1).map(([, p]) => p)).toEqual([{ conversationId: A }, { conversationId: null }]);
    expect(emits(2)).toHaveLength(0);
  });

  it('resends the kept value on the socket of a new identity while the hook is mounted', () => {
    scriptRefresh();
    renderProvider(<Presence initial={A} />);
    signIn('T1');
    act(() => socketAt(1).fire('connect'));
    signIn('T2');
    act(() => socketAt(2).fire('connect'));
    expect(emits(2)).toEqual([[PRESENCE, { conversationId: A }]]);
  });

  it('does not emit twice for the same value', () => {
    scriptRefresh();
    renderProvider(<Presence initial={A} />);
    signIn('T1');
    act(() => socketAt(1).fire('connect'));
    act(() => setId(A));
    act(() => setId(null));
    act(() => setId(null));
    expect(emits().map(([, p]) => p)).toEqual([{ conversationId: A }, { conversationId: null }]);
  });

  it('is a no-op outside a provider', () => {
    expect(() => render(<Presence initial={A} />)).not.toThrow();
  });
});
