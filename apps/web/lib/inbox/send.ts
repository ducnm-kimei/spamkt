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
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { useToast } from '@/components/ui/toast';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';
import {
  mergeMessagePages,
  withPendingSends,
  type ConversationPage,
  type MessagePage,
  type PendingSend,
} from './model';
import { INBOX_KEYS, refreshNewestMessages, type MessagesData } from './queries';

type Detail = components['schemas']['ConversationDetailDto'];
const LIST_KEY = ['inbox', 'list'] as const;
const keyOf = (m: InboxMessage) => m.externalMessageId ?? m.id;

/** Puts a server message into the loaded pages: where its key already is, else into the first. */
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
      : [...withPendingSends(old.pages, new Map([[key, { state: null, message }]])).pages];
    return { ...old, pages };
  });
}

/** `disconnected`: the server refused because the Zalo account needs a new QR scan. */
export type SendOutcome = boolean | 'disconnected';
const isDisconnected = (error: unknown) =>
  error instanceof ApiError &&
  error.status === 409 &&
  error.code === CHAT_SEND_ERROR_CODES.CHANNEL_ACCOUNT_DISCONNECTED;

/** Retryable by the same key: no answer at all, a 5xx, or a 429. */
const retryable = (error: unknown) =>
  !(error instanceof ApiError) || error.status >= 500 || error.status === 429;

export function useSendMessage(conversationId: string, me: Me | undefined) {
  const client = useQueryClient();
  const session = useAuthSession();
  // The web's own sends by key, outside the query cache (a refetch cannot wipe them): shown
  // through withPendingSends until a loaded page holds the server copy.
  const [sends, setSends] = useState<ReadonlyMap<string, PendingSend>>(() => new Map());
  const [lockedByConflict, setLockedByConflict] = useState(false);
  const { toast } = useToast();
  const t = useTranslations('inbox.send');
  // Event-handler state, not for render: the temporary message of each send that may still be
  // retried by the same key, its image file (images only), and the keys whose POST is running
  // (a second click must not post).
  const temps = useRef(new Map<string, InboxMessage>());
  const files = useRef(new Map<string, File>());
  const previews = useRef(new Map<string, string>());
  const inFlight = useRef(new Set<string>());

  /** Blob URLs of temporary bubbles are revoked once replaced by the server copy or on unmount. */
  const revokePreview = useCallback((key: string) => {
    const url = previews.current.get(key);
    if (url === undefined) return;
    previews.current.delete(key);
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
  }, []);
  useEffect(
    () => () => {
      for (const url of previews.current.values())
        if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
      previews.current.clear();
    },
    [],
  );

  const mark = useCallback((key: string, value: PendingSend | null) => {
    setSends((old) => {
      const next = new Map(old);
      if (value) next.set(key, value);
      else next.delete(key);
      return next;
    });
  }, []);

  /** Shared failure handling of one POST of one key: nothing was stored on `disconnected`. */
  const failed = useCallback(
    (key: string, temp: InboxMessage, error: unknown, again: boolean): SendOutcome => {
      const status = error instanceof ApiError ? error.status : null;
      if (retryable(error)) {
        mark(key, { state: 'failed_local', message: temp });
        return false;
      }
      // Never queued. A first try leaves no failed bubble (the composer takes the draft back);
      // a [Gửi lại] keeps its bubble, the only place that still holds the content.
      if (isDisconnected(error)) {
        if (again) mark(key, { state: 'failed_local', message: temp });
        else {
          temps.current.delete(key);
          files.current.delete(key);
          revokePreview(key);
          mark(key, null);
        }
        toast({ title: t('disconnected'), kind: 'error' });
        void client.invalidateQueries({
          queryKey: INBOX_KEYS.conversation(conversationId),
          exact: true,
        });
        return 'disconnected';
      }
      temps.current.delete(key);
      files.current.delete(key);
      if (
        status === 409 &&
        (error as ApiError).code === CHAT_SEND_ERROR_CODES.CHANNEL_ACCOUNT_REMOVED
      ) {
        mark(key, null);
        setLockedByConflict(true);
        return false;
      }
      // Out of scope now (403/404): the detail tells whether this viewer may still send.
      if (status === 403 || status === 404) {
        void client.invalidateQueries({ queryKey: INBOX_KEYS.conversation(conversationId) });
      }
      // Key reused, invalid body, …: a final failure (the generic sentence, no [Gửi lại]).
      mark(key, { state: null, message: { ...temp, sendStatus: 'failed', sendError: null } });
      return false;
    },
    [client, conversationId, mark, revokePreview, toast, t],
  );

  /** One POST of one key; true once the API took the message (202). */
  const post = useCallback(
    async (key: string, again = false): Promise<SendOutcome> => {
      const temp = temps.current.get(key);
      if (!temp || inFlight.current.has(key)) return false;
      inFlight.current.add(key);
      mark(key, { state: 'sending', message: temp });
      try {
        const message = await unwrap(
          session.api().POST('/conversations/{id}/messages', {
            params: { path: { id: conversationId } },
            body: { externalMessageId: key, text: temp.text ?? '' },
          }),
        );
        putMessage(client, conversationId, message);
        temps.current.delete(key);
        mark(key, null);
        return true;
      } catch (error) {
        return failed(key, temp, error, again);
      } finally {
        inFlight.current.delete(key);
        // Only the previews and the order of the list change.
        void client.invalidateQueries({ queryKey: LIST_KEY });
      }
    },
    [client, session, conversationId, mark, failed],
  );

  /** One image POST of one key (same idempotency key on a network retry). */
  const postImage = useCallback(
    async (key: string, again = false): Promise<SendOutcome> => {
      const temp = temps.current.get(key);
      const file = files.current.get(key);
      if (!temp || !file || inFlight.current.has(key)) return false;
      inFlight.current.add(key);
      mark(key, { state: 'sending', message: temp });
      try {
        const message = await unwrap(
          session.api().POST('/conversations/{id}/images', {
            params: { path: { id: conversationId }, header: { 'X-Client-Message-Id': key } },
            headers: { 'Content-Type': file.type },
            body: file as unknown as string,
            bodySerializer: (body) => body as never,
          }),
        );
        putMessage(client, conversationId, message);
        temps.current.delete(key);
        files.current.delete(key);
        revokePreview(key);
        mark(key, null);
        return true;
      } catch (error) {
        return failed(key, temp, error, again);
      } finally {
        inFlight.current.delete(key);
        void client.invalidateQueries({ queryKey: LIST_KEY });
      }
    },
    [client, session, conversationId, mark, failed, revokePreview],
  );

  /** A new message: a new key, shown at once as a temporary message, then POSTed. */
  const send = useCallback(
    (text: string): Promise<SendOutcome> => {
      const key = crypto.randomUUID();
      temps.current.set(key, {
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
      return post(key);
    },
    [me, post],
  );

  /** A new image: a new key, an optimistic preview, then the image POST. */
  const sendImage = useCallback(
    (file: File): Promise<SendOutcome> => {
      const key = crypto.randomUUID();
      const preview = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null;
      if (preview !== null) previews.current.set(key, preview);
      temps.current.set(key, {
        id: key,
        sentAt: new Date().toISOString(),
        direction: 'outbound',
        origin: 'staff',
        contentKind: 'photo',
        text: null,
        recalled: false,
        sendStatus: 'queued',
        sendError: null,
        externalMessageId: key,
        sentBy: me ? { id: me.user.id, name: me.user.fullName } : null,
        senderName: null,
        attachments: [
          {
            id: key,
            kind: 'photo',
            status: 'stored',
            mimeType: file.type,
            sizeBytes: file.size,
            width: null,
            height: null,
            fileName: null,
            url: preview,
            thumbnailUrl: null,
            errorCode: null,
          },
        ],
      });
      files.current.set(key, file);
      return postImage(key);
    },
    [me, postImage],
  );

  /** [Gửi lại] after a network failure: the same key, so the server keeps one message. */
  const retryLocal = useCallback(
    (key: string) => void (files.current.has(key) ? postImage(key, true) : post(key, true)),
    [post, postImage],
  );

  // "Gửi lại" of an `unknown` message is a new message on purpose: the first may have arrived.
  return { sends, lockedByConflict, send, sendImage, resendAsNew: send, retryLocal };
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
      if (isDisconnected(error)) {
        toast({ title: t('disconnected'), kind: 'error' });
        void client.invalidateQueries({ queryKey: INBOX_KEYS.conversation(conversationId) });
        return;
      }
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
