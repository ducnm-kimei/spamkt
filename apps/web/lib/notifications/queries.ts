'use client';
// S3-17d; US-INB-12; brainstorm §3.8: the caller's own notifications (the API lists and scopes
// them; invariant 2). Items carry no message or note text (invariant 7). Reads and writes go
// through the generated client only.
import { NOTIFICATION_PAGE_DEFAULT_LIMIT, REALTIME_EVENTS } from '@spamkt/shared';
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useRealtimeEvent, useRealtimeSync } from '@/lib/realtime/realtime-provider';

export type NotificationPage = components['schemas']['NotificationListDto'];
export type NotificationRow = components['schemas']['NotificationItemDto'];
export type NotificationsData = InfiniteData<NotificationPage, string | undefined>;
export type MarkRead = { ids: string[] } | { all: true };

export const NOTIFICATION_KEYS = { all: ['notifications'] } as const;
const COALESCE_MS = 300;

/** Where a notification opens; null when the conversation is no longer the caller's to see. */
export function notificationHref(
  item: Pick<NotificationRow, 'kind' | 'conversation' | 'noteId'>,
): string | null {
  if (item.conversation === null) return null;
  const base = `/hop-chat/${item.conversation.id}`;
  return item.kind === 'mention' && item.noteId ? `${base}?note=${item.noteId}` : base;
}

/** Newest first, 20 a page; older pages through `nextCursor`. */
export function useNotifications() {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: NOTIFICATION_KEYS.all,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/notifications', {
          params: {
            query: {
              limit: NOTIFICATION_PAGE_DEFAULT_LIMIT,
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

/** Marks rows read; on success patches `readAt` and the unread count from the response. */
export function useMarkNotificationsRead() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: MarkRead) => unwrap(session.api().POST('/notifications/read', { body })),
    onSuccess: ({ unreadCount }, body) => {
      const now = new Date().toISOString();
      const wanted = 'ids' in body ? new Set(body.ids) : null;
      client.setQueryData<NotificationsData>(
        NOTIFICATION_KEYS.all,
        (old) =>
          old && {
            ...old,
            pages: old.pages.map((page) => ({
              ...page,
              unreadCount,
              items: page.items.map((row) =>
                row.readAt === null && (wanted === null || wanted.has(row.id))
                  ? { ...row, readAt: now }
                  : row,
              ),
            })),
          },
      );
    },
  });
}

/** Reloads the list on `notifications.changed` (at most once per 300 ms) and on every resync. */
export function useNotificationsRealtime(): void {
  const client = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const reload = useCallback(() => {
    if (timer.current) return; // the trailing run reads the newest state anyway
    timer.current = setTimeout(() => {
      timer.current = null;
      client.invalidateQueries({ queryKey: NOTIFICATION_KEYS.all }).catch(() => undefined);
    }, COALESCE_MS);
  }, [client]);
  useRealtimeEvent(REALTIME_EVENTS.notificationsChanged, reload);
  useRealtimeSync([], reload);
}
