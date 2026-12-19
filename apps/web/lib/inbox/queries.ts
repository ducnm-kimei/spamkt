'use client';
// Data of the inbox list (S2-17b; brainstorm D5, D6). The API scopes every list and counter to the
// caller (CLAUDE.md invariant 2); the web only picks the `queue` of the tab it shows.
import { CHANNEL_HEALTH_LIST_MAX_LIMIT, INBOX_PAGE_DEFAULT_LIMIT } from '@spamkt/shared';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import { useEffect } from 'react';
import { unwrap, type ApiClient } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import {
  mergeConversationPages,
  mergeMessagePages,
  type ConversationPage,
  type InboxFilters,
  type InboxTab,
  type InboxTabKey,
  type MessagePage,
} from './model';

export type ChannelStatusRow = components['schemas']['ChannelStatusItemDto'];

export const INBOX_KEYS = {
  all: ['inbox'],
  list: (filters: InboxFilters) => ['inbox', 'list', filters] as const,
  counts: ['inbox', 'counts'],
  channelStatus: ['inbox', 'channel-status'],
  conversation: (id: string) => ['inbox', 'conversation', id] as const,
  messages: (id: string) => ['inbox', 'messages', id] as const,
} as const;

/** Hard bound on the status pages read (a tenant has a handful of branches). */
const MAX_PAGES = 10;
const STATUS_RELOAD_MS = 300_000;

export type ListData = InfiniteData<ConversationPage, string | undefined>;
const LIST_KEY = ['inbox', 'list'] as const;
/** The `queue` each tab asks for (the same as inboxTabsOf gives it). */
const QUEUE_OF: Record<InboxTabKey, InboxTab['queue']> = {
  all: undefined,
  mine: 'exclude',
  unassigned: 'unassigned',
};

const readConversations = (
  api: ApiClient,
  filters: InboxFilters,
  queue: InboxTab['queue'],
  cursor?: string,
): Promise<ConversationPage> =>
  unwrap(
    api.GET('/conversations', {
      params: {
        query: {
          limit: INBOX_PAGE_DEFAULT_LIMIT,
          ...(queue ? { queue } : {}),
          ...(filters.status ? { status: filters.status } : {}),
          ...(filters.account ? { channelAccountId: filters.account } : {}),
          ...(filters.unread ? { unread: 'true' as const } : {}),
          ...(filters.overdue ? { sla: 'overdue' as const } : {}),
          ...(filters.assignee ? { assigneeUserId: filters.assignee } : {}),
          ...(filters.tag ? { tagId: filters.tag } : {}),
          ...(filters.q ? { q: filters.q } : {}),
          ...(cursor ? { cursor } : {}),
        },
      },
    }),
  );

/** Newest first, 30 a page; the next page through `nextCursor`. */
export function useConversationList(filters: InboxFilters, queue: InboxTab['queue']) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: INBOX_KEYS.list(filters),
    queryFn: ({ pageParam }) => readConversations(session.api(), filters, queue, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: 10_000,
  });
}

const FILTER_OPTIONS_STALE_MS = 300_000;
const ASSIGNEE_OPTIONS_LIMIT = 100;

/** S3-17c: the tags to filter by (the API refuses it without customer.view: ask only with it). */
export function useCustomerTagDefs(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: ['inbox', 'filter-tags'],
    queryFn: () => unwrap(session.api().GET('/customer-tags')),
    select: (data) => data.items.filter((tag) => !tag.archived),
    enabled,
    staleTime: FILTER_OPTIONS_STALE_MS,
  });
}

/** S3-17c: the active staff to filter by (user.manage only), one page, just id and name. */
export function useAssigneeOptions(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: ['inbox', 'filter-assignees'],
    queryFn: () =>
      unwrap(
        session.api().GET('/users', {
          params: { query: { status: 'active', limit: ASSIGNEE_OPTIONS_LIMIT } },
        }),
      ),
    select: (data) => data.items.map(({ id, fullName }) => ({ id, fullName })),
    enabled,
    staleTime: FILTER_OPTIONS_STALE_MS,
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

// S2-17c: the open conversation (brainstorm D6, D10, D14). Every read is scoped by the API: another
// tenant's or an out-of-scope id is a 404, the same as a missing one.
export type MessagesData = InfiniteData<MessagePage, string | undefined>;
const PENDING_POLL_MS = 5_000;
const PENDING_POLL_MAX = 12;

export function useConversation(id: string) {
  const session = useAuthSession();
  return useQuery({
    queryKey: INBOX_KEYS.conversation(id),
    queryFn: () => unwrap(session.api().GET('/conversations/{id}', { params: { path: { id } } })),
    staleTime: 10_000,
  });
}

const readMessages = (api: ApiClient, id: string, cursor?: string): Promise<MessagePage> =>
  unwrap(
    api.GET('/conversations/{id}/messages', {
      params: {
        path: { id },
        query: { limit: INBOX_PAGE_DEFAULT_LIMIT, ...(cursor ? { cursor } : {}) },
      },
    }),
  );

/** Newest first, 30 a page; older pages through `nextCursor`. */
export function useMessages(id: string) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: INBOX_KEYS.messages(id),
    queryFn: ({ pageParam }) => readMessages(session.api(), id, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: 10_000,
  });
}

/** Reads the newest page and merges it into what is loaded (D12), instead of a full refetch. */
export async function refreshNewestMessages(client: QueryClient, api: ApiClient, id: string) {
  const head = await readMessages(api, id);
  client.setQueryData<MessagesData>(INBOX_KEYS.messages(id), (old) => {
    if (!old) return { pages: [head], pageParams: [undefined] };
    const pages = mergeMessagePages(old.pages, head);
    return { pages, pageParams: pages.length === old.pages.length ? old.pageParams : [undefined] };
  });
}

/** S2-09 sends no event once a file is stored: re-read the first page every 5 s, 12 times at most. */
export function usePendingMediaPoll(id: string, firstPage: MessagePage | undefined) {
  const client = useQueryClient();
  const session = useAuthSession();
  const pending =
    firstPage?.items.some((m) => m.attachments.some((a) => a.status === 'pending')) ?? false;
  useEffect(() => {
    if (!pending) return undefined;
    let polls = 0;
    const timer = setInterval(() => {
      polls += 1;
      if (polls >= PENDING_POLL_MAX) clearInterval(timer);
      refreshNewestMessages(client, session.api(), id).catch(() => undefined);
    }, PENDING_POLL_MS);
    return () => clearInterval(timer);
  }, [pending, id, client, session]);
}

/** POST without a body marks up to the newest message; the list rows get the new unread count. */
export function useMarkRead(id: string) {
  const client = useQueryClient();
  const session = useAuthSession();
  return useMutation({
    mutationFn: () =>
      unwrap(session.api().POST('/conversations/{id}/read', { params: { path: { id } } })),
    onSuccess: (result) => {
      client.setQueriesData<InfiniteData<ConversationPage>>(
        { queryKey: ['inbox', 'list'] },
        (old) =>
          old && {
            ...old,
            pages: old.pages.map((page) => ({
              ...page,
              items: page.items.map((row) =>
                row.id === result.conversationId
                  ? { ...row, unreadCount: result.unreadCount }
                  : row,
              ),
            })),
          },
      );
    },
  });
}

// S2-17e: realtime catch-up (brainstorm D12). An event reloads only the first page of a list and
// merges it: a full refetch would read every loaded page again (34 requests at 1.000 rows).
/** Reads the first page of the list cached under `key` and merges it into the loaded pages. */
export async function refreshListHead(client: QueryClient, api: ApiClient, key: QueryKey) {
  const filters = key[2] as InboxFilters | undefined;
  if (key[0] !== 'inbox' || key[1] !== 'list' || !filters) return;
  const head = await readConversations(api, filters, QUEUE_OF[filters.tab]);
  // A search list drops rows that no longer match: its first page replaces the cache.
  client.setQueryData<ListData>(
    key,
    (old) =>
      old &&
      (filters.q
        ? { pages: [head], pageParams: old.pageParams.slice(0, 1) }
        : { ...old, pages: mergeConversationPages(old.pages, head) }),
  );
}

/**
 * After a reconnect or `realtime.resync` (events may be lost): every list back to its first page
 * then reloaded (one request each), the counter and the open conversation reloaded, its newest
 * page merged (a head sharing nothing with the cache replaces it, mergeMessagePages).
 */
export async function resetInbox(client: QueryClient, api: ApiClient, openId: string | null) {
  client.setQueriesData<ListData>(
    { queryKey: LIST_KEY },
    (old) => old && { pages: old.pages.slice(0, 1), pageParams: old.pageParams.slice(0, 1) },
  );
  await Promise.allSettled([
    client.invalidateQueries({ queryKey: LIST_KEY }),
    client.invalidateQueries({ queryKey: INBOX_KEYS.counts }),
    ...(openId === null
      ? []
      : [
          client.invalidateQueries({ queryKey: INBOX_KEYS.conversation(openId) }),
          refreshNewestMessages(client, api, openId),
        ]),
  ]);
}
