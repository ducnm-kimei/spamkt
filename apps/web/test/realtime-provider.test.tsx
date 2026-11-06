// @vitest-environment jsdom
// S2-16a: the realtime client. The socket is a fake (vi.mock of lib/realtime/socket); the refresh
// endpoint is a scripted fetch. Nothing leaves the process.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuthSession } from '../lib/auth/auth-provider';
import type { AuthSession } from '../lib/auth/session';
import {
  RealtimeProvider,
  useRealtimeEvent,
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
      for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
    }
  }
  const sockets: FakeSocket[] = [];
  return { FakeSocket, sockets, log };
});

vi.mock('@/lib/realtime/socket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/realtime/socket')>()),
  openRealtimeSocket: (getToken: () => string | null) => {
    const socket = new fake.FakeSocket(getToken, fake.sockets.length + 1);
    fake.sockets.push(socket);
    return socket;
  },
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

  it('opens a fresh socket for a token it did not ask for (an API call refreshed)', async () => {
    scriptRefresh();
    renderProvider();
    signIn('T1');
    await act(() => session.refresh());
    expect(fake.log).toEqual(['open:1', 'connect:1', 'disconnect:1', 'open:2', 'connect:2']);
    expect(socketAt(2).getToken()).toBe('T2');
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

  it('refreshes when the server cuts the socket, and reconnects on ok', async () => {
    const refreshes = scriptRefresh();
    renderProvider();
    signIn('T1');
    act(() => socketAt(1).fire('disconnect', 'io server disconnect'));
    await waitFor(() => expect(socketAt(1).connect).toHaveBeenCalledTimes(2));
    expect(refreshes()).toBe(1);
    expect(socketAt(1).getToken()).toBe('T2');
    // Any other reason: Socket.IO reconnects by itself.
    act(() => socketAt(1).fire('disconnect', 'transport close'));
    expect(refreshes()).toBe(1);
    expect(socketAt(1).connect).toHaveBeenCalledTimes(2);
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

  it('syncs on a listed event, on resync and on reconnect, not on the first connect', () => {
    scriptRefresh();
    const onSync = vi.fn();
    renderProvider(<Hooks onHealth={() => {}} onSync={onSync} />);
    signIn('T1');
    const socket = socketAt(1);
    act(() => socket.fire('connect'));
    act(() => socket.fire('message.received', message));
    expect(onSync).not.toHaveBeenCalled();
    act(() => socket.fire('channel.health_changed', health));
    expect(onSync).toHaveBeenCalledTimes(1);
    act(() => socket.fire('realtime.resync', {}));
    expect(onSync).toHaveBeenCalledTimes(2);
    act(() => socket.fire('connect'));
    expect(onSync).toHaveBeenCalledTimes(3);
  });

  it('is a no-op outside a provider', () => {
    expect(() => render(<Hooks onHealth={() => {}} onSync={() => {}} />)).not.toThrow();
  });
});
