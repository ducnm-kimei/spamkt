'use client';
// The inbox's realtime (S2-17e; US-INB-07; brainstorm D12, D14; S2-15 D7, D9). An event is a thin
// hint computed with the API's own scope: the client reloads through the API and trusts nothing
// more than the payload. A list reloads its first page only and merges it; bursts are coalesced to
// one reload per key every 300 ms. The open conversation's newest page is merged likewise; marking
// it read is the pane's own rule (useMarkReadWhenSeen: a new newest inbound message, tab visible).
// No infinite query is ever refetched from an event.
import { REALTIME_EVENTS } from '@spamkt/shared';
import { useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import {
  useRealtimeConnected,
  useRealtimeEvent,
  useRealtimeSync,
} from '@/lib/realtime/realtime-provider';
import { ASSIGNEE_KEYS } from './assignees';
import { mergeConversationPages, type InboxFilters } from './model';
import { NOTE_KEYS, refreshNewestNotes } from './notes';
import {
  INBOX_KEYS,
  refreshListHead,
  refreshNewestMessages,
  resetInbox,
  type ListData,
  type MessagesData,
} from './queries';

type Detail = components['schemas']['ConversationDetailDto'];
const COALESCE_MS = 300;
const LIST_KEY = ['inbox', 'list'] as const;

const listKeys = (client: QueryClient): QueryKey[] =>
  client
    .getQueryCache()
    .findAll({ queryKey: LIST_KEY })
    .map((query) => query.queryKey);

/** Runs each key's reload at most once per COALESCE_MS (trailing); every timer dies on unmount. */
function useCoalescer() {
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
    };
  }, []);
  return useCallback((key: string, run: () => Promise<unknown>) => {
    const pending = timers.current;
    if (pending.has(key)) return; // the trailing run reads the newest state anyway
    pending.set(
      key,
      setTimeout(() => {
        pending.delete(key);
        run().catch(() => undefined); // a failed reload waits for the next event or sync
      }, COALESCE_MS),
    );
  }, []);
}

export function useInboxRealtime(openConversationId: string | null): void {
  const client = useQueryClient();
  const session = useAuthSession();
  const schedule = useCoalescer();
  const open = useRef(openConversationId);
  useEffect(() => {
    open.current = openConversationId;
  });

  const reloadLists = () => {
    for (const key of listKeys(client)) {
      schedule(JSON.stringify(key), () => refreshListHead(client, session.api(), key));
    }
  };
  /** S3-17c: only the lists asked with `sla=overdue` (a row may enter or leave them). */
  const reloadOverdueLists = () => {
    for (const key of listKeys(client)) {
      if ((key[2] as InboxFilters | undefined)?.overdue) {
        schedule(JSON.stringify(key), () => refreshListHead(client, session.api(), key));
      }
    }
  };
  const reloadMessages = (id: string) =>
    schedule(`messages:${id}`, () => refreshNewestMessages(client, session.api(), id));

  useRealtimeEvent(REALTIME_EVENTS.messageReceived, (event) => {
    reloadLists();
    schedule('counts', () => client.invalidateQueries({ queryKey: INBOX_KEYS.counts }));
    if (event.conversationId === open.current) reloadMessages(event.conversationId);
  });

  // S3-17e; US-INB-11: a note written or deleted; the open thread reads its newest note page.
  const reloadNotes = (id: string) =>
    schedule(`notes:${id}`, () => refreshNewestNotes(client, session.api(), id));
  useRealtimeEvent(REALTIME_EVENTS.noteCreated, (event) => {
    if (event.conversationId === open.current) reloadNotes(event.conversationId);
  });
  useRealtimeEvent(REALTIME_EVENTS.noteDeleted, (event) => {
    if (event.conversationId === open.current) reloadNotes(event.conversationId);
  });

  useRealtimeEvent(REALTIME_EVENTS.messageStatusChanged, (event) => {
    // The server may have cleared the row's preview; conversation.updated does not carry it.
    if (event.status === 'failed' || event.status === 'unknown') reloadLists();
    const key = INBOX_KEYS.messages(event.conversationId);
    const held = client
      .getQueryData<MessagesData>(key)
      ?.pages.some((page) => page.items.some((m) => m.id === event.messageId));
    if (held) {
      client.setQueryData<MessagesData>(
        key,
        (old) =>
          old && {
            ...old,
            pages: old.pages.map((page) => ({
              ...page,
              items: page.items.map((m) =>
                m.id === event.messageId
                  ? { ...m, sendStatus: event.status, sendError: event.error }
                  : m,
              ),
            })),
          },
      );
    } else if (event.conversationId === open.current) {
      // Not loaded yet (the 202 has not replaced the temporary message, say): read the head.
      reloadMessages(event.conversationId);
    }
  });

  useRealtimeEvent(REALTIME_EVENTS.conversationUpdated, (event) => {
    const { conversationId: id, status, lastMessageAt } = event;
    let found = false;
    let waiting = false;
    for (const key of listKeys(client)) {
      client.setQueryData<ListData>(key, (old) => {
        const row = old?.pages.flatMap((page) => page.items).find((r) => r.id === id);
        if (!old || !row) return old;
        found = true;
        waiting ||= row.slaOverdue || row.awaitingReplySince !== null;
        // A head of one known row: the merge only re-sorts, every page keeps its size.
        const head = { items: [{ ...row, status, lastMessageAt }], nextCursor: null };
        return { ...old, pages: mergeConversationPages(old.pages, head) };
      });
    }
    client.setQueryData<Detail>(
      INBOX_KEYS.conversation(id),
      (old) => old && { ...old, status, lastMessageAt },
    );
    if (!found) reloadLists();
    // S3-17c: the end of an overdue wait (a reply, "Xong") only comes through this event, and the
    // row's `awaitingReplySince` / `slaOverdue` are the server's to say: read them again.
    else if (waiting) {
      reloadLists();
      schedule(`conversation:${id}`, () =>
        client.invalidateQueries({ queryKey: INBOX_KEYS.conversation(id) }),
      );
    }
  });

  // S3-17c; US-INB-14/15; brainstorm §3.7: past the SLA. Patch the rows the caches hold; a list
  // filtered by `overdue` may gain the row, so its first page is read again.
  useRealtimeEvent(REALTIME_EVENTS.conversationSlaOverdue, (event) => {
    const { conversationId: id, awaitingReplySince } = event;
    for (const key of listKeys(client)) {
      client.setQueryData<ListData>(key, (old) => {
        const row = old?.pages.flatMap((page) => page.items).find((r) => r.id === id);
        if (!old || !row) return old;
        const patched = { ...row, slaOverdue: true, awaitingReplySince };
        const head = { items: [patched], nextCursor: null };
        return { ...old, pages: mergeConversationPages(old.pages, head) };
      });
    }
    client.setQueryData<Detail>(
      INBOX_KEYS.conversation(id),
      (old) => old && { ...old, slaOverdue: true, awaitingReplySince },
    );
    reloadOverdueLists();
  });

  // S3-06c: an assignee change moves threads between tabs ("Của tôi", the queue): reload.
  useRealtimeEvent(REALTIME_EVENTS.conversationAssigneesChanged, ({ conversationId: id }) => {
    reloadLists();
    schedule('counts', () => client.invalidateQueries({ queryKey: INBOX_KEYS.counts }));
    if (id === open.current) {
      schedule(`conversation:${id}`, () =>
        client.invalidateQueries({ queryKey: INBOX_KEYS.conversation(id) }),
      );
      // S3-17g: the queue hint and the assignee list follow the change.
      schedule(`assignees:${id}`, () =>
        client.invalidateQueries({ queryKey: ASSIGNEE_KEYS.list(id) }),
      );
    }
  });

  // Out of this user's scope now: forget its row, detail and messages, then reload.
  useRealtimeEvent(REALTIME_EVENTS.conversationAccessRevoked, ({ conversationId: id }) => {
    for (const key of listKeys(client)) {
      client.setQueryData<ListData>(
        key,
        (old) =>
          old && {
            ...old,
            pages: old.pages.map((page) => ({
              ...page,
              items: page.items.filter((row) => row.id !== id),
            })),
          },
      );
    }
    client.removeQueries({ queryKey: INBOX_KEYS.conversation(id), exact: true });
    client.removeQueries({ queryKey: INBOX_KEYS.messages(id), exact: true });
    client.removeQueries({ queryKey: NOTE_KEYS.notes(id), exact: true });
    reloadLists();
    schedule('counts', () => client.invalidateQueries({ queryKey: INBOX_KEYS.counts }));
  });

  // The first connect after mount brings nothing new (the screen has just loaded through the
  // API); every later one, and `realtime.resync`, may follow lost events. Mounted while already
  // connected, there is no such first connect: every sync counts.
  const connected = useRealtimeConnected();
  const skipNext = useRef<boolean | null>(null);
  if (skipNext.current === null) skipNext.current = !connected;
  useRealtimeSync([], () => {
    if (skipNext.current) {
      skipNext.current = false;
      return;
    }
    resetInbox(client, session.api(), open.current).catch(() => undefined);
    // S3-17e: lost events may include notes; the open thread's stream is read again too.
    if (open.current !== null) {
      void client.invalidateQueries({ queryKey: NOTE_KEYS.notes(open.current) });
    }
  });
}
