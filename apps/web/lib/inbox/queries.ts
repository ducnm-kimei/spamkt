'use client';
// Data of the inbox list (S2-17b; brainstorm D5, D6). The API scopes every list and counter to the
// caller (CLAUDE.md invariant 2); the web only picks the `queue` of the tab it shows.
import { CHANNEL_HEALTH_LIST_MAX_LIMIT, INBOX_PAGE_DEFAULT_LIMIT } from '@spamkt/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { InboxFilters, InboxTab } from './model';

export type ChannelStatusRow = components['schemas']['ChannelStatusItemDto'];

export const INBOX_KEYS = {
  all: ['inbox'],
  list: (filters: InboxFilters) => ['inbox', 'list', filters] as const,
  counts: ['inbox', 'counts'],
  channelStatus: ['inbox', 'channel-status'],
} as const;

/** Hard bound on the status pages read (a tenant has a handful of branches). */
const MAX_PAGES = 10;
const STATUS_RELOAD_MS = 300_000;

/** Newest first, 30 a page; the next page through `nextCursor`. */
export function useConversationList(filters: InboxFilters, queue: InboxTab['queue']) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: INBOX_KEYS.list(filters),
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/conversations', {
          params: {
            query: {
              limit: INBOX_PAGE_DEFAULT_LIMIT,
              ...(queue ? { queue } : {}),
              ...(filters.status ? { status: filters.status } : {}),
              ...(filters.account ? { channelAccountId: filters.account } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: 10_000,
  });
}

/** "Chưa phân công (n)": asked only when that tab is shown. */
export function useConversationCounts(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: INBOX_KEYS.counts,
    queryFn: () => unwrap(session.api().GET('/conversations/counts')),
    enabled,
    staleTime: 10_000,
  });
}

/** Every Zalo account in the caller's chat scope with an ok/degraded flag, at most MAX_PAGES. */
export function useChannelStatus() {
  const session = useAuthSession();
  return useQuery({
    queryKey: INBOX_KEYS.channelStatus,
    queryFn: async () => {
      const read = (cursor: string | undefined) =>
        unwrap(
          session.api().GET('/channel-accounts/status', {
            params: {
              query: { limit: CHANNEL_HEALTH_LIST_MAX_LIMIT, ...(cursor ? { cursor } : {}) },
            },
          }),
        );
      const first = await read(undefined);
      const items: ChannelStatusRow[] = [...first.items];
      let cursor = first.nextCursor;
      for (let page = 1; page < MAX_PAGES && cursor !== null; page += 1) {
        const next = await read(cursor);
        items.push(...next.items);
        cursor = next.nextCursor;
      }
      return items;
    },
    refetchInterval: STATUS_RELOAD_MS,
    staleTime: 10_000,
  });
}
