'use client';
// TanStack Query for the web app. One QueryClient per mounted provider, created lazily in state and
// never at module level, so a server render never shares one request's cache with another and a
// page load starts empty. Nothing is persisted (no storage, no IndexedDB): authenticated data lives
// in memory only and goes with the tab.
//
// The provider sits in the root layout and outlives a session. RULE: whoever ends or replaces a
// session (S1-17i's auth layer: login, logout, terminal refresh failure, session replacement, tenant
// or user change) calls resetQueryCache(client) before the next identity renders anything. Query
// keys are scoped too (lib/query-keys.ts), but the reset does not depend on knowing the old scope.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { ApiError } from './api/client';

/** Retries after a query's first failure, for transient failures only. */
export const MAX_QUERY_RETRIES = 2;

// 408 Request Timeout and 429 Too Many Requests are transient by definition. (Retry-After is not
// carried by ApiError yet; the default backoff, 1 s then 2 s, applies.)
const TRANSIENT_STATUSES = new Set([408, 429]);
// What fetch rejects with when the request never got an answer: Chromium, Firefox, Safari, undici.
const FETCH_NETWORK_MESSAGE =
  /^(?:Failed to fetch|NetworkError when attempting to fetch resource\.?|Load failed|fetch failed)$/;

/**
 * Whether a failure may go away on its own: a network failure of fetch, 5xx, 408 or 429. Everything
 * else is deterministic and fails the same way again: other 4xx (401 belongs to the auth client, 403
 * and 404 are permission and scope decisions), a 2xx without a JSON body (INVALID_RESPONSE, e.g. a
 * captive portal page), and errors thrown by the query function itself (ZodError, SyntaxError, a
 * TypeError from a bug).
 */
export function isTransientError(error: unknown): boolean {
  if (error instanceof ApiError) return error.status >= 500 || TRANSIENT_STATUSES.has(error.status);
  if (error instanceof Error && error.name === 'NetworkError') return true;
  return error instanceof TypeError && FETCH_NETWORK_MESSAGE.test(error.message);
}

export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  return failureCount < MAX_QUERY_RETRIES && isTransientError(error);
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      // Data rendered moments ago is not refetched on every mount.
      queries: { retry: shouldRetryQuery, staleTime: 30_000 },
      // A mutation may have reached the server before failing; repeating it is the user's call.
      mutations: { retry: false },
    },
  });
}

/** Drops every query and mutation, in flight or cached: call on every session boundary (above). */
export function resetQueryCache(client: QueryClient): void {
  void client.cancelQueries();
  client.clear();
}

export function QueryProvider({ children }: Readonly<{ children: ReactNode }>) {
  const [client] = useState(createQueryClient);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
