'use client';
// React side of lib/auth/session.ts: one AuthSession per mounted provider (never module-level, so a
// server render never shares one request's credentials with another). The session reports every
// change of identity (login, logout, unrecoverable 401) and the query cache is dropped before the
// next identity renders anything (lib/query-provider.tsx RULE).
import { useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useState, useSyncExternalStore, type ReactNode } from 'react';
import { resetQueryCache } from '../query-provider';
import { AuthSession, type AuthStatus } from './session';

const AuthContext = createContext<AuthSession | null>(null);

export function AuthProvider({ children }: Readonly<{ children: ReactNode }>) {
  const queryClient = useQueryClient();
  const [session] = useState(
    () => new AuthSession({ onChange: () => resetQueryCache(queryClient) }),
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
