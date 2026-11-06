'use client';
// The realtime channel of the signed-in area (S2-16a; brainstorm D2; S2-15 D2, D3, D7, D9). Events
// are thin hints: screens reload through the API on one, on reconnect and on `realtime.resync`.
// - One socket while `authenticated`. Identity change: a new token the provider did not ask for (a
//   login over the old one, or an API call's refresh) closes the socket BEFORE a new one opens, so
//   the old user's connection hears nothing more; a token from its own refresh keeps the socket.
// - `connect_error`: an auth code refreshes once then reconnects; again right after a refresh, or
//   any other code / network: retry after 5 s, doubling, at most 60 s. The server cutting the
//   socket (revoked session): refresh, reconnect only on 'ok'. Nothing is logged or stored.
import { REALTIME_EVENTS, type RealtimeEventName, type RealtimeServerEvents } from '@spamkt/shared';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useAuthSession, useAuthStatus } from '@/lib/auth/auth-provider';
import type { AuthSession } from '@/lib/auth/session';
import {
  handshakeCode,
  isAuthRefusal,
  openRealtimeSocket,
  REALTIME_PARSERS,
  type PayloadParser,
} from '@/lib/realtime/socket';

const FIRST_DELAY_MS = 5_000;
const MAX_DELAY_MS = 60_000;

type Handler = (payload: unknown) => void;
type Hub = ReturnType<typeof createHub>;

function createHub() {
  const handlers = new Map<RealtimeEventName, Set<Handler>>();
  const syncs = new Set<() => void>();
  return {
    subscribe(event: RealtimeEventName, handler: Handler): () => void {
      const set = handlers.get(event) ?? new Set<Handler>();
      handlers.set(event, set);
      set.add(handler);
      return () => void set.delete(handler);
    },
    onSync(handler: () => void): () => void {
      syncs.add(handler);
      return () => void syncs.delete(handler);
    },
    emit(event: RealtimeEventName, payload: unknown) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload);
    },
    sync() {
      for (const handler of [...syncs]) handler();
    },
  };
}

const RealtimeContext = createContext<Pick<Hub, 'subscribe' | 'onSync'> | null>(null);

/** Keeps one socket for the signed-in identity; returns the teardown. */
function connectRealtime(session: AuthSession, hub: Hub): () => void {
  let token = session.accessToken();
  let ownRefreshes = 0;
  let connectedBefore = false; // the first connect is not a reconnect
  let close: (() => void) | null = null;

  const open = () => {
    const socket = openRealtimeSocket(() => session.accessToken());
    let closed = false;
    let delay = FIRST_DELAY_MS;
    let refreshed = false; // an auth refusal right after a successful refresh backs off instead
    let timer: ReturnType<typeof setTimeout> | undefined;

    const retryLater = () => {
      socket.disconnect(); // Socket.IO's own retries stop: one schedule, ours
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!closed) socket.connect();
      }, delay);
      delay = Math.min(delay * 2, MAX_DELAY_MS);
    };
    const refreshThenConnect = async () => {
      ownRefreshes++; // a token change while this runs is ours, not a new identity
      const outcome = await session.refresh().finally(() => ownRefreshes--);
      if (closed) return;
      if (outcome === 'ok') {
        refreshed = true;
        socket.connect();
      } else if (outcome === 'error') retryLater(); // offline: the session itself is still valid
    };

    socket.on('connect', () => {
      delay = FIRST_DELAY_MS;
      refreshed = false;
      if (connectedBefore) hub.sync();
      connectedBefore = true;
    });
    socket.on('connect_error', (error) => {
      if (isAuthRefusal(handshakeCode(error)) && !refreshed) void refreshThenConnect();
      else retryLater();
    });
    socket.on('disconnect', (reason) => {
      if (reason === 'io server disconnect') void refreshThenConnect();
    });
    for (const event of Object.values(REALTIME_EVENTS)) {
      socket.on(event, (payload: unknown) => {
        hub.emit(event, payload);
        if (event === REALTIME_EVENTS.resync) hub.sync();
      });
    }
    socket.connect();
    close = () => {
      closed = true;
      clearTimeout(timer);
      socket.disconnect();
      socket.off();
    };
  };
  const shut = () => {
    close?.();
    close = null;
  };

  const onSessionChange = () => {
    const next = session.accessToken();
    if (session.getStatus() !== 'authenticated') {
      token = next;
      shut();
      return;
    }
    if (next === token) return;
    token = next;
    if (ownRefreshes > 0 && close) return; // our refresh: the next handshake reads the new token
    shut(); // first, so the old identity's socket is gone before the new one opens
    open();
  };

  open();
  const unsubscribe = session.subscribe(onSessionChange);
  return () => {
    unsubscribe();
    shut();
  };
}

export function RealtimeProvider({ children }: Readonly<{ children: ReactNode }>) {
  const session = useAuthSession();
  const status = useAuthStatus();
  const [hub] = useState(createHub);
  useEffect(() => {
    if (status !== 'authenticated') return undefined;
    return connectRealtime(session, hub);
  }, [session, status, hub]);
  return <RealtimeContext.Provider value={hub}>{children}</RealtimeContext.Provider>;
}

/** Calls `handler` with each valid payload of `event`; an invalid one is dropped. No-op outside. */
export function useRealtimeEvent<E extends keyof RealtimeServerEvents>(
  event: E,
  handler: (payload: RealtimeServerEvents[E]) => void,
): void {
  const hub = useContext(RealtimeContext);
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  });
  useEffect(() => {
    if (!hub) return undefined;
    const schema: PayloadParser<RealtimeServerEvents[E]> = REALTIME_PARSERS[event];
    return hub.subscribe(event, (payload) => {
      const parsed = schema.safeParse(payload);
      if (parsed.success) latest.current(parsed.data);
    });
  }, [hub, event]);
}

/** Calls `onSync` on any listed event (valid payload), on `realtime.resync` and on reconnect. */
export function useRealtimeSync(events: readonly RealtimeEventName[], onSync: () => void): void {
  const hub = useContext(RealtimeContext);
  const latest = useRef(onSync);
  useEffect(() => {
    latest.current = onSync;
  });
  const key = events.join(' ');
  useEffect(() => {
    if (!hub) return undefined;
    const fire = () => latest.current();
    const names = key.split(' ').filter((name): name is RealtimeEventName => {
      return Object.hasOwn(REALTIME_PARSERS, name) && name !== REALTIME_EVENTS.resync; // a sync
    });
    const offs = [
      hub.onSync(fire),
      ...names.map((name) =>
        hub.subscribe(name, (payload) => {
          if (REALTIME_PARSERS[name].safeParse(payload).success) fire();
        }),
      ),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [hub, key]);
}
