'use client';
// TanStack Query for the web app. One QueryClient per mounted provider, created lazily in state and
// never at module level, so a server render never shares one request's cache with another and a
// page load starts empty. Nothing is persisted (no storage, no IndexedDB): authenticated data lives
// in memory only and goes with the tab.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { ApiError } from './api/client';

/** Retries after a query's first failure, for network errors and 5xx only. */
export const MAX_QUERY_RETRIES = 2;

/**
 * A 4xx answer does not change on retry: 401 belongs to the auth client (refresh once, then replay),
 * 403 and 404 are permission and scope decisions, the rest are request errors. Network failures and
 * 5xx may be transient and are retried a bounded number of times.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.status < 500) return false;
  return failureCount < MAX_QUERY_RETRIES;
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

export function QueryProvider({ children }: Readonly<{ children: ReactNode }>) {
  const [client] = useState(createQueryClient);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
