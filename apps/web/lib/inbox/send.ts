'use client';
// Every send of the inbox (S2-17d; US-INB-06, -08; brainstorm D9, D11). The only ways out are
// POST /conversations/{id}/messages and POST /messages/{id}/retry: the API queues the message per
// Zalo account (CLAUDE.md invariant 6) and checks chat.send on every call (invariant 2). The client
// makes the idempotency key: a network retry reuses it (one message on the server), "Gửi lại"
// after `unknown` makes a new one, only after a confirmation and never by itself. The text of a
// message is never logged, toasted or stored outside memory (invariant 7).
import { CHAT_SEND_ERROR_CODES, type InboxMessage } from '@spamkt/shared';
import {
  useMutation,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { useToast } from '@/components/ui/toast';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';
import {
  mergeMessagePages,
  type ConversationPage,
  type LocalSendState,
  type MessagePage,
} from './model';
import { INBOX_KEYS, refreshNewestMessages, type MessagesData } from './queries';

type Detail = components['schemas']['ConversationDetailDto'];
const LIST_KEY = ['inbox', 'list'] as const;
const keyOf = (m: InboxMessage) => m.externalMessageId ?? m.id;

/** Puts a message into the loaded pages: where its key already is, else atop the first page. */
function putMessage(client: QueryClient, id: string, message: InboxMessage) {
  const key = keyOf(message);
  const holds = (page: MessagePage) => page.items.some((m) => keyOf(m) === key);
  client.setQueryData<MessagesData>(INBOX_KEYS.messages(id), (old) => {
    if (!old) return old;
    const [first] = old.pages;
    if (first && holds(first)) {
      // The first page shares the key, so the merge keeps every page and re-sorts by sentAt.
      const head = { items: [message], nextCursor: null };
      return { ...old, pages: mergeMessagePages(old.pages, head) };
    }
    const pages = old.pages.some(holds)
      ? old.pages.map((p) => ({
          ...p,
          items: p.items.map((m) => (keyOf(m) === key ? message : m)),
        }))
      : old.pages.map((p, i) => (i === 0 ? { ...p, items: [message, ...p.items] } : p));
    return { ...old, pages };
  });
}

/** Changes the loaded message of one key; null removes it. */
function editMessage(
  client: QueryClient,
  id: string,
  key: string,
  edit: (message: InboxMessage) => InboxMessage | null,
) {
  const apply = (m: InboxMessage) => (keyOf(m) === key ? edit(m) : m);
  client.setQueryData<MessagesData>(
    INBOX_KEYS.messages(id),
    (old) =>
      old && {
        ...old,
        pages: old.pages.map((p) => ({ ...p, items: p.items.flatMap((m) => apply(m) ?? []) })),
      },
  );
}

/** Retryable by the same key: no answer at all, a 5xx, or a 429. */
const retryable = (error: unknown) =>
  !(error instanceof ApiError) || error.status >= 500 || error.status === 429;

export function useSendMessage(conversationId: string, me: Me | undefined) {
  const client = useQueryClient();
  const session = useAuthSession();
  /** The web's own sends by key: the POST is running, or it failed before the API took it. */
  const [local, setLocal] = useState<ReadonlyMap<string, LocalSendState>>(() => new Map());
  const [lockedByConflict, setLockedByConflict] = useState(false);
  // Event-handler state, not for render: the text of each pending or failed send (for a retry by
  // the same key) and the keys whose POST is running (a second click must not post twice).
  const texts = useRef(new Map<string, string>());
  const inFlight = useRef(new Set<string>());

  const mark = useCallback((key: string, value: LocalSendState | null) => {
    setLocal((old) => {
      const next = new Map(old);
      if (value) next.set(key, value);
      else next.delete(key);
      return next;
    });
  }, []);

  /** One POST of one key; true once the API took the message (202). */
  const post = useCallback(
    async (key: string, text: string): Promise<boolean> => {
      if (inFlight.current.has(key)) return false;
      inFlight.current.add(key);
      mark(key, 'sending');
      try {
        const message = await unwrap(
          session.api().POST('/conversations/{id}/messages', {
            params: { path: { id: conversationId } },
            body: { externalMessageId: key, text },
          }),
        );
        putMessage(client, conversationId, message);
        texts.current.delete(key);
        mark(key, null);
        return true;
      } catch (error) {
        if (
          error instanceof ApiError &&
          error.status === 409 &&
          error.code === CHAT_SEND_ERROR_CODES.CHANNEL_ACCOUNT_REMOVED
        ) {
          editMessage(client, conversationId, key, () => null);
          setLockedByConflict(true);
        } else if (retryable(error)) {
          mark(key, 'failed_local');
          return false;
        } else {
          // Key reused or invalid body: a final failure (the generic sentence, no [Gửi lại]).
          editMessage(client, conversationId, key, (m) => ({
            ...m,
            sendStatus: 'failed',
            sendError: null,
          }));
        }
        texts.current.delete(key);
        mark(key, null);
        return false;
      } finally {
        inFlight.current.delete(key);
        // Only the previews and the order of the list change.
        void client.invalidateQueries({ queryKey: LIST_KEY });
      }
    },
    [client, session, conversationId, mark],
  );

  /** A new message: a new key, shown at once as a temporary message, then POSTed. */
  const send = useCallback(
    (text: string): Promise<boolean> => {
      const key = crypto.randomUUID();
      texts.current.set(key, text);
      putMessage(client, conversationId, {
        id: key,
        sentAt: new Date().toISOString(),
        direction: 'outbound',
        origin: 'staff',
        contentKind: 'text',
        text,
        recalled: false,
        sendStatus: 'queued',
        sendError: null,
        externalMessageId: key,
        sentBy: me ? { id: me.user.id, name: me.user.fullName } : null,
        senderName: null,
        attachments: [],
      });
      return post(key, text);
    },
    [client, conversationId, me, post],
  );

  /** [Gửi lại] after a network failure: the same key, so the server keeps one message. */
  const retryLocal = useCallback(
    (key: string) => {
      const text = texts.current.get(key);
      if (text !== undefined) void post(key, text);
    },
    [post],
  );

  // "Gửi lại" of an `unknown` message is a new message on purpose: the first may have arrived.
  return { local, lockedByConflict, send, resendAsNew: send, retryLocal };
}

/** [Gửi lại] of a failed server message with a retryable error: that message is queued again. */
export function useRetryMessage(conversationId: string) {
  const client = useQueryClient();
  const session = useAuthSession();
  const { toast } = useToast();
  const t = useTranslations('inbox.send');
  return useMutation({
    mutationFn: (messageId: string) =>
      unwrap(session.api().POST('/messages/{id}/retry', { params: { path: { id: messageId } } })),
    onSuccess: (message) => putMessage(client, conversationId, message),
    onError: (error) => {
      // Not retryable any more (or the account is gone): the newest page tells what it is now.
      if (error instanceof ApiError && error.status === 409) {
        refreshNewestMessages(client, session.api(), conversationId).catch(() => undefined);
      } else {
        toast({ title: t('retryError'), kind: 'error' });
      }
    },
    onSettled: () => void client.invalidateQueries({ queryKey: LIST_KEY }),
  });
}

/** "Xong" (US-INB-08): the status is patched in the detail and in every loaded list. */
export function useMarkDone(conversationId: string) {
  const client = useQueryClient();
  const session = useAuthSession();
  const { toast } = useToast();
  const t = useTranslations('inbox.send');
  return useMutation({
    mutationFn: () =>
      unwrap(
        session.api().POST('/conversations/{id}/done', {
          params: { path: { id: conversationId } },
        }),
      ),
    onSuccess: (result) => {
      client.setQueryData<Detail>(
        INBOX_KEYS.conversation(conversationId),
        (old) => old && { ...old, status: result.status, statusAt: result.statusAt },
      );
      client.setQueriesData<InfiniteData<ConversationPage>>(
        { queryKey: LIST_KEY },
        (old) =>
          old && {
            ...old,
            pages: old.pages.map((page) => ({
              ...page,
              items: page.items.map((row) =>
                row.id === result.id ? { ...row, status: result.status } : row,
              ),
            })),
          },
      );
    },
    onError: () => toast({ title: t('doneError'), kind: 'error' }),
  });
}
