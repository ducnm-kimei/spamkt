'use client';
// The realtime channel of the signed-in area (S2-16a; brainstorm D2; S2-15 D2, D3, D7, D9). Events
// are thin hints: screens reload through the API on one, on every connect and on `realtime.resync`.
// - One socket while `authenticated`. A change of identity (`identityGeneration()`: login, logout)
//   closes it BEFORE a new one opens; a refreshed token keeps it (the next handshake reads it).
// - `connect_error`: an auth code refreshes (after 0–2 s of jitter, so tabs do not race on the
//   rotating refresh cookie) then reconnects; refused again right after a refresh, or any other
//   code / network: retry after 5 s, doubling, at most 60 s. The server cutting the socket:
//   reconnect after 0.5–3 s of jitter, no refresh (the handshake decides). Nothing is logged.
import {
  REALTIME_CLIENT_EVENTS,
  REALTIME_EVENTS,
  type RealtimeEventName,
  type RealtimeServerEvents,
} from '@spamkt/shared';
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useAuthSession, useAuthStatus } from '@/lib/auth/auth-provider';
import type { AuthSession } from '@/lib/auth/session';
import {
  handshakeCode,
  isAuthRefusal,
  openRealtimeSocket,
  REALTIME_PARSERS,
  realtimeRandom,
  type PayloadParser,
} from '@/lib/realtime/socket';

const FIRST_DELAY_MS = 5_000;
const MAX_DELAY_MS = 60_000;
/** S3-19b: resend of the open conversation (the server keeps it 60 s). */
export const PRESENCE_HEARTBEAT_MS = 25_000;
const jitter = (min: number, max: number) => min + realtimeRandom() * (max - min);

type Handler = (payload: unknown) => void;
type Hub = ReturnType<typeof createHub>;

function createHub() {
  const handlers = new Map<RealtimeEventName, Set<Handler>>();
  const syncs = new Set<() => void>();
  // S2-17e: whether a socket is connected right now, for the "Đang kết nối lại…" strip.
  const watchers = new Set<() => void>();
  let connected = false;
  // S3-19b: the conversation this tab reports as open; the socket of the moment sends it.
  let presence: string | null = null;
  let sender: ((value: string | null) => void) | null = null;
  return {
    setPresence(value: string | null) {
      if (presence === value) return;
      presence = value;
      sender?.(value);
    },
    getPresence: () => presence,
    attachSender(fn: (value: string | null) => void): () => void {
      sender = fn;
      return () => {
        if (sender === fn) sender = null;
      };
    },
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
    setConnected(value: boolean) {
      if (connected === value) return;
      connected = value;
      for (const watcher of [...watchers]) watcher();
    },
    watchConnected(watcher: () => void): () => void {
      watchers.add(watcher);
      return () => void watchers.delete(watcher);
    },
    isConnected: () => connected,
  };
}

type HubView = Pick<Hub, 'subscribe' | 'onSync' | 'watchConnected' | 'isConnected' | 'setPresence'>;
const RealtimeContext = createContext<HubView | null>(null);

/** Keeps one socket for the signed-in identity; returns the teardown. */
function connectRealtime(session: AuthSession, hub: Hub): () => void {
  let close: (() => void) | null = null;
  let generation = session.identityGeneration();

  const open = () => {
    const socket = openRealtimeSocket(() => session.accessToken());
    let closed = false;
    let delay = FIRST_DELAY_MS;
    let refreshed = false; // no connect since the last refresh: a new refusal backs off first
    let timer: ReturnType<typeof setTimeout> | undefined;

    const later = (ms: number, run: () => void) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!closed) run();
      }, ms);
    };
    const connect = () => void socket.connect();
    const retryLater = () => {
      socket.disconnect(); // Socket.IO's own retries stop: one schedule, ours
      later(delay, connect);
      delay = Math.min(delay * 2, MAX_DELAY_MS);
    };
    const refreshThenConnect = async () => {
      const outcome = await session.refresh();
      if (closed) return; // logout or a new identity: the listener already moved on
      if (outcome === 'ok') {
        refreshed = true;
        connect();
      } else if (outcome === 'error') retryLater(); // offline: the session itself is still valid
      // 'invalid': the session ended; the listener closed this socket
    };

    const sendPresence = (value: string | null) => {
      if (!socket.connected) return;
      socket.emit(REALTIME_CLIENT_EVENTS.pushPresence, { conversationId: value });
    };
    const detach = hub.attachSender(sendPresence);
    const heartbeat = setInterval(() => {
      const value = hub.getPresence();
      if (value !== null) sendPresence(value);
    }, PRESENCE_HEARTBEAT_MS);

    socket.on('connect', () => {
      delay = FIRST_DELAY_MS;
      refreshed = false;
      const value = hub.getPresence();
      if (value !== null) sendPresence(value);
      hub.setConnected(true);
      hub.sync(); // events may have been missed before this handshake: reload through the API
    });
    socket.on('connect_error', (error) => {
      hub.setConnected(false);
      if (isAuthRefusal(handshakeCode(error)) && !refreshed) {
        const refusedToken = session.accessToken();
        later(jitter(0, 2_000), () => {
          // An API call refreshed meanwhile: just try the new token.
          if (session.accessToken() !== refusedToken) connect();
          else void refreshThenConnect();
        });
      } else retryLater(); // `refreshed` clears only on a connect: never refresh in a loop
    });
    socket.on('disconnect', (reason) => {
      hub.setConnected(false);
      if (reason === 'io server disconnect') later(jitter(500, 3_000), connect);
    });
    for (const event of Object.values(REALTIME_EVENTS)) {
      socket.on(event, (payload: unknown) => {
        hub.emit(event, payload);
        if (event === REALTIME_EVENTS.resync) hub.sync();
      });
    }
    connect();
    close = () => {
      closed = true;
      clearTimeout(timer);
      clearInterval(heartbeat);
      detach();
      socket.disconnect();
      socket.off();
      hub.setConnected(false);
    };
  };
  const shut = () => {
    close?.();
    close = null;
  };

  const onSessionChange = (): void => {
    if (session.getStatus() !== 'authenticated') return shut();
    const next = session.identityGeneration();
    if (next === generation && close) return; // a refreshed token: same identity, same socket
    generation = next;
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

/** `onSync` on a listed event (valid payload), `realtime.resync`, every connect (first too). */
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

const alwaysConnected = () => true;
const watchNothing = () => () => undefined;

/** Whether the socket is connected now; true outside a provider (and on the server). */
export function useRealtimeConnected(): boolean {
  const hub = useContext(RealtimeContext);
  return useSyncExternalStore(
    hub?.watchConnected ?? watchNothing,
    hub?.isConnected ?? alwaysConnected,
    alwaysConnected,
  );
}

/** S3-19b: reports `conversationId` (null: none) as the open conversation; no-op outside. */
export function useRealtimePresence(conversationId: string | null): void {
  const hub = useContext(RealtimeContext);
  // Set on every change (no null in between: a switch A -> B emits A then B), cleared only on unmount.
  useEffect(() => {
    hub?.setPresence(conversationId);
  }, [hub, conversationId]);
  useEffect(() => (hub ? () => hub.setPresence(null) : undefined), [hub]);
}
