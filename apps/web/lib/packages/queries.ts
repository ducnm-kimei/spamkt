'use client';
// S13-02a; invariants 2, 7: read queries of the customer "Liệu trình" tab. The API scopes and
// masks everything; the server computes displayStatus.
import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

const PAGE = 50;

const all = (id: string) => ['customers', 'packages', id] as const;
export const PACKAGE_KEYS = {
  all,
  list: (id: string) => [...all(id), 'list'] as const,
  usages: (id: string, pid: string) => [...all(id), 'usages', pid] as const,
};

/** Every page is read, so the tab never shows a partial list. */
export function useCustomerPackages(id: string, options: { enabled?: boolean } = {}) {
  const session = useAuthSession();
  const query = useInfiniteQuery({
    queryKey: PACKAGE_KEYS.list(id),
    enabled: options.enabled ?? true,
    retry: false,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/customers/{id}/packages', {
          params: {
            path: { id },
            query: { limit: PAGE, ...(pageParam ? { cursor: pageParam } : {}) },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = query;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
  return { ...query, complete: query.isSuccess && !hasNextPage };
}

/** Lazy: only fetched once the card's history is opened. */
export function usePackageUsages(id: string, pid: string, enabled: boolean) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: PACKAGE_KEYS.usages(id, pid),
    enabled,
    retry: false,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/customers/{id}/packages/{pid}/usages', {
          params: {
            path: { id, pid },
            query: { limit: PAGE, ...(pageParam ? { cursor: pageParam } : {}) },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
}
