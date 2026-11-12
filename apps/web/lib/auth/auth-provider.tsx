'use client';
// React side of lib/auth/session.ts: one AuthSession per mounted provider (never module-level, so a
// server render never shares one request's credentials with another). The session reports every
// change of identity (login, logout, unrecoverable 401) and the query cache is dropped before the
// next identity renders anything (lib/query-provider.tsx RULE).
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { unsubscribeBrowser } from '@/lib/push/device';
import { resetQueryCache } from '../query-provider';
import { AuthSession, type AuthStatus } from './session';

const AuthContext = createContext<AuthSession | null>(null);

// The session starts 'unknown' and does not call the API by itself: the signed-in area (AppShell,
// components/app/app-shell.tsx) calls session.ensure() on mount, public pages (login, activation)
// never need a refresh.
export function AuthProvider({
  kind,
  children,
}: Readonly<{ kind?: 'tenant' | 'platform'; children: ReactNode }>) {
  const queryClient = useQueryClient();
  const clientRef = useRef(queryClient);
  useEffect(() => {
    clientRef.current = queryClient;
  }, [queryClient]);
  const [session] = useState(
    () =>
      new AuthSession({
        kind,
        onChange: () => resetQueryCache(clientRef.current),
        // S3-19d (US-PUSH-08; brainstorm §3.5; WSM lesson 9): a tenant logout drops this browser's
        // push subscription first (best effort, 2 s at most). navigator is read only when called
        // (no window on the server). The Super Admin has no push: nothing to drop.
        ...(kind === 'platform'
          ? {}
          : {
              beforeLogout: () =>
                unsubscribeBrowser(
                  typeof navigator === 'undefined' ? undefined : navigator.serviceWorker?.ready,
                ),
            }),
      }),
  );
  return <AuthContext.Provider value={session}>{children}</AuthContext.Provider>;
}

/** The session object: `.api()`, `.publicApi()`, `.establish()`, `.logout()`. Call it from event
 * handlers and query functions, not during render (the clients are browser-only). */
export function useAuthSession(): AuthSession {
  const session = useContext(AuthContext);
  if (!session) throw new Error('useAuthSession must be used inside <AuthProvider>');
  return session;
}

export function useAuthStatus(): AuthStatus {
  const session = useAuthSession();
  return useSyncExternalStore(session.subscribe, session.getStatus, () => 'unknown');
}
