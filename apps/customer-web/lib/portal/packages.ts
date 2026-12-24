'use client';
// Read hooks for the signed-in customer's treatment packages (list, detail, session timeline).
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { call, portalClient } from './public';

export const PACKAGES_KEY = ['portal', 'me', 'packages'] as const;

export function usePackages() {
  return useInfiniteQuery({
    queryKey: [...PACKAGES_KEY, 'list'],
    queryFn: ({ pageParam }) =>
      call(() =>
        portalClient().GET('/portal/me/packages', {
          params: { query: { limit: 20, cursor: pageParam } },
        }),
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchOnWindowFocus: true,
  });
}

export function usePackage(id: string) {
  return useQuery({
    queryKey: [...PACKAGES_KEY, 'detail', id],
    queryFn: () =>
      call(() => portalClient().GET('/portal/me/packages/{id}', { params: { path: { id } } })),
  });
}

export function usePackageSessions(id: string) {
  return useInfiniteQuery({
    queryKey: [...PACKAGES_KEY, 'sessions', id],
    queryFn: ({ pageParam }) =>
      call(() =>
        portalClient().GET('/portal/me/packages/{id}/sessions', {
          params: { path: { id }, query: { limit: 20, cursor: pageParam } },
        }),
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchOnWindowFocus: true,
  });
}
