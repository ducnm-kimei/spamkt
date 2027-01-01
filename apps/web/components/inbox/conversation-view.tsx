'use client';
// The open conversation (S2-17c; US-INB-02, -03, -05; wireframe inbox.md notes 8–12, 14–16,
// "Mobile: hội thoại"): header, messages and the customer panel. Every read is scoped by the API
// (CLAUDE.md invariant 2): another tenant's or an out-of-scope id is the same 404 as a missing one,
// and the screen says only "not found". The phone is shown exactly as the API returns it (masked
// without customer.phone.full). Phase d: the composer, [Gửi lại] and "Xong", shown only when the
// server says this viewer may send here (`canSend`); realtime comes in phase e. S3-17e
// (US-INB-11; brainstorm §3.5): internal notes are read as their own stream and shown in the
// thread by time; a failed notes read never blocks the messages. S3-17g (US-INB-13; brainstorm
// §3.7; invariants 2, 6): the queue hint comes from the assignee list; after the first reply the
// list is read again and the notice says when another person became the customer's sale.
import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CheckCheck, PanelRight, Phone, UserRound, UsersRound } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { REALTIME_EVENTS } from '@spamkt/shared';
import { ForbiddenPage } from '@/components/app/status-page';
import { Avatar } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, useMe } from '@/lib/auth/use-me';
import { requestCall } from '@/lib/calls/events';
import { inQueue, queueOutcome, useAssignees } from '@/lib/inbox/assignees';
import {
  composerStateOf,
  conversationAvatarOf,
  threadItemsOf,
  withPendingSends,
  type MessagePage,
} from '@/lib/inbox/model';
import {
  INBOX_KEYS,
  refreshNewestMessages,
  useChannelStatus,
  useConversation,
  useMarkRead,
  useMessages,
  usePendingMediaPoll,
} from '@/lib/inbox/queries';
import { useCreateNote, useDeleteNote, useNotes } from '@/lib/inbox/notes';
import { useMarkDone, useRetryMessage, useSendMessage } from '@/lib/inbox/send';
import { useRealtimeEvent } from '@/lib/realtime/realtime-provider';
import { cn } from '@/lib/utils';
import { AssigneeChips } from './assignee-section';
import { Composer } from './composer';
import { CustomerPanel } from './customer-panel';
import { SendViewContext, type SendView } from './message-bubble';
import { MessageList } from './message-list';
import { OptOutLine } from './opt-out-line';
import { SendActions } from './send-actions';

const SKELETON_ROWS = 6;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function ConversationView({ id }: Readonly<{ id: string }>) {
  const t = useTranslations('inbox');
  const params = useSearchParams();
  const search = params.toString();
  const client = useQueryClient();
  const session = useAuthSession();
  const detail = useConversation(id);
  const messages = useMessages(id);
  const notes = useNotes(id);
  const deleteNote = useDeleteNote(id);
  const createNote = useCreateNote(id);
  const channelStatus = useChannelStatus();
  const [infoOpen, setInfoOpen] = useState(false);
  const firstPage = messages.data?.pages[0];
  usePendingMediaPoll(id, firstPage);
  useMarkReadWhenSeen(id, firstPage);
  const me = useMe();
  const sender = useSendMessage(id, me.data);
  const retry = useRetryMessage(id);
  const done = useMarkDone(id);
  const composerState = composerStateOf({
    canSend: detail.data?.canSend ?? false,
    removed: detail.data?.channelAccount.removed ?? false,
    lockedByConflict: sender.lockedByConflict,
  });
  const isUserThread = detail.data?.threadType === 'user';
  const assignees = useAssignees(id, isUserThread);
  const assigneeItems = assignees.data?.items;
  const queueHint =
    composerState === 'editable' && isUserThread && !!assigneeItems && inQueue(assigneeItems);
  const needsReconnect = detail.data?.channelAccount.needsReconnect ?? false;
  const { toast } = useToast();
  const tSend = useTranslations('inbox.send');
  // The detail carries the session flag: read it again when an account's state changes (a
  // reconnect of the socket already reloads the detail: lib/inbox/realtime.ts).
  // Only this conversation's account: each detail read may be audited (customer.phone_viewed).
  const accountId = detail.data?.channelAccountId;
  const reloadDetail = useCallback(() => {
    void client.invalidateQueries({ queryKey: INBOX_KEYS.conversation(id), exact: true });
  }, [client, id]);
  useRealtimeEvent(REALTIME_EVENTS.channelStatusChanged, (event) => {
    if (event.channelAccountId === accountId) reloadDetail();
  });
  const [queueNotice, setQueueNotice] = useState<'lost' | null>(null);
  useEffect(() => setQueueNotice(null), [id]);
  const meId = me.data?.user.id;
  const { send, sendImage } = sender;
  const { refetch: refetchAssignees } = assignees;
  // A send made while the customer waits in the queue: read the assignees again afterwards.
  // An image goes first, then its text as a second message (Zalo sends one content per message).
  const sendAndWatchQueue = useCallback(
    async (text: string, image?: File) => {
      const before = queueHint ? assigneeItems : undefined;
      const imageResult = image ? await sendImage(image) : false;
      const textResult = text.trim() ? await send(text) : false;
      const sent = imageResult === true || textResult === true;
      if (sent && before && meId) {
        const after = (await refetchAssignees()).data?.items;
        if (after && queueOutcome(before, after, meId) === 'lost') setQueueNotice('lost');
      }
      // What the server refused goes back into the composer.
      return {
        restoreText: textResult === 'disconnected',
        restoreImage: imageResult === 'disconnected',
      };
    },
    [send, sendImage, queueHint, assigneeItems, meId, refetchAssignees],
  );
  const retryingId = retry.isPending ? retry.variables : undefined;
  const { sends, retryLocal, resendAsNew } = sender;
  const cached = messages.data?.pages;
  const shown = useMemo(() => withPendingSends(cached ?? [], sends), [cached, sends]);
  const { local } = shown;
  const noteList = notes.data?.pages;
  const thread = useMemo(
    () => threadItemsOf(shown.pages, noteList ?? [], messages.hasNextPage),
    [shown.pages, noteList, messages.hasNextPage],
  );
  const { needOlderNotes } = thread;
  const {
    fetchNextPage: fetchOlderNotes,
    isFetchingNextPage: fetchingOlderNotes,
    isFetchNextPageError: olderNotesFailed,
  } = notes;
  // The note stream must reach back as far as the messages shown (its own cursor).
  useEffect(() => {
    // A failed older page is not retried by itself (it would loop); the notice's retry does it.
    if (needOlderNotes && !fetchingOlderNotes && !olderNotesFailed) void fetchOlderNotes();
  }, [needOlderNotes, fetchingOlderNotes, olderNotesFailed, fetchOlderNotes]);
  const focusRaw = params.get('note');
  const focusNoteId = focusRaw && UUID.test(focusRaw) ? focusRaw.toLowerCase() : undefined;
  // A campaign reply link opens the thread at that message (`?tin=`).
  const messageRaw = params.get('tin');
  const focusMessageId = messageRaw && UUID.test(messageRaw) ? messageRaw.toLowerCase() : undefined;
  const refuseSend = useCallback(() => {
    toast({ title: tSend('disconnected'), kind: 'error' });
    reloadDetail();
  }, [toast, tSend, reloadDetail]);
  const sendView = useMemo<SendView>(() => {
    // No [Gửi lại] without chat.send here, nor once the Zalo account is gone.
    const recalled = { conversationId: id, canViewRecalled: detail.data?.canViewRecalled ?? false };
    if (composerState !== 'editable') return { local, ...recalled };
    return {
      local,
      ...recalled,
      renderSendActions: (message, state) => (
        <SendActions
          message={message}
          state={state}
          retrying={retryingId === message.id}
          onRetry={needsReconnect ? refuseSend : retry.mutate}
          onRetryLocal={needsReconnect ? refuseSend : retryLocal}
          onResendAsNew={needsReconnect ? refuseSend : (text) => void resendAsNew(text)}
        />
      ),
    };
  }, [
    id,
    detail.data?.canViewRecalled,
    local,
    composerState,
    retryingId,
    retry.mutate,
    retryLocal,
    resendAsNew,
    needsReconnect,
    refuseSend,
  ]);

  const failed = [detail, messages].find((q) => q.isError && !q.data);
  const status = failed?.error instanceof ApiError ? failed.error.status : null;
  if (status === 404) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-surface p-6 text-center">
        <h2 className="text-lg font-semibold">{t('conversation.notFound')}</h2>
        <Link href="/hop-chat" className={buttonVariants({ variant: 'outline' })}>
          {t('conversation.backToInbox')}
        </Link>
      </div>
    );
  }
  if (status === 403) return <ForbiddenPage />;
  if (failed) {
    return (
      <div className="flex flex-col items-start gap-2 p-4">
        <Notice tone="danger" live>
          {t('loadError')}
        </Notice>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            if (detail.isError) void detail.refetch();
            if (messages.isError) void messages.refetch();
          }}
        >
          {t('retry')}
        </Button>
      </div>
    );
  }
  if (!detail.data || !messages.data) {
    return (
      <ul
        aria-busy="true"
        aria-label={t('conversation.loading')}
        className="flex flex-col gap-3 p-4"
      >
        {Array.from({ length: SKELETON_ROWS }, (_, i) => (
          <li key={i} className={cn('w-2/3', i % 2 === 1 && 'self-end')}>
            <Skeleton
              className={cn(
                'h-10',
                i % 2 === 1 ? 'rounded-[14px_2px_14px_14px]' : 'rounded-[2px_14px_14px_14px]',
              )}
            />
          </li>
        ))}
      </ul>
    );
  }

  const conversation = detail.data;
  const customer = conversation.threadType === 'user' ? conversation.customer : null;
  const name =
    conversation.name ?? t(conversation.threadType === 'group' ? 'unnamedGroup' : 'unknownName');
  const account = conversation.channelAccount.displayName;
  const avatar = conversationAvatarOf({
    threadType: conversation.threadType,
    name: conversation.avatarName,
  });
  const health = channelStatus.data?.find(
    (row) => row.channelAccountId === conversation.channelAccountId,
  )?.status;
  return (
    <div
      className={cn(
        'grid min-h-0 flex-1',
        customer
          ? 'grid-cols-[minmax(0,1fr)_244px] min-[1600px]:grid-cols-[minmax(0,1fr)_280px] min-[1101px]:max-[1350px]:grid-cols-[minmax(0,1fr)_215px] max-[1100px]:grid-cols-1'
          : 'grid-cols-1',
      )}
    >
      <section aria-label={name} className="flex min-h-0 min-w-0 flex-col bg-surface">
        <header className="flex h-[73px] shrink-0 items-center gap-2 border-b border-line bg-surface-raised px-4 phone:h-[66px] phone:px-2.5">
          <Link
            href={search ? `/hop-chat?${search}` : '/hop-chat'}
            aria-label={t('conversation.back')}
            className={cn(
              buttonVariants({ variant: 'ghost', size: 'icon' }),
              'hidden phone:inline-flex',
            )}
          >
            <ArrowLeft aria-hidden="true" className="size-5" />
          </Link>
          <Avatar
            decorative
            src={conversation.avatarUrl}
            name={avatar.kind === 'initials' ? avatar.name : ''}
            icon={
              avatar.kind === 'group'
                ? UsersRound
                : avatar.kind === 'person'
                  ? UserRound
                  : undefined
            }
          />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-semibold">
              {conversation.threadType === 'group' ? <span>{t('group')} </span> : null}
              {name}
            </h2>
            <div className="flex items-center gap-1.5 text-xs text-ink-muted">
              {health ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-2 shrink-0 rounded-full',
                    health === 'ok' ? 'bg-success' : 'bg-warning',
                  )}
                />
              ) : null}
              <p className="truncate">
                {conversation.branchName}
                {account ? ` · ${t('conversation.zalo', { name: account })}` : null}
              </p>
            </div>
            {isUserThread && assigneeItems ? <AssigneeChips items={assigneeItems} /> : null}
          </div>
          {conversation.status === 'done' ? (
            <Badge tone="neutral">
              <span aria-hidden="true">✓</span> {t('status.done')}
            </Badge>
          ) : conversation.canSend ? (
            <Button
              variant="outline"
              size="sm"
              aria-disabled={done.isPending}
              onClick={() => done.mutate()}
            >
              <CheckCheck aria-hidden="true" className="size-4" />
              {t('conversation.done')}
            </Button>
          ) : null}
          {customer && conversation.canSend && me.data && can(me.data, 'call.answer') ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('conversation.call')}
              title={t('conversation.call')}
              onClick={() => requestCall(id)}
            >
              <Phone aria-hidden="true" className="size-5" />
            </Button>
          ) : null}
          {customer ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('conversation.info')}
              onClick={() => setInfoOpen(true)}
              className="min-[1101px]:hidden"
            >
              <PanelRight aria-hidden="true" className="size-5" />
            </Button>
          ) : null}
        </header>
        <SendViewContext.Provider value={sendView}>
          {notes.isError && (!notes.data || olderNotesFailed) ? (
            <div className="flex items-center gap-2 px-4 py-1">
              <Notice tone="warning">{t('note.loadError')}</Notice>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void (notes.data ? fetchOlderNotes() : notes.refetch())}
              >
                {t('retry')}
              </Button>
            </div>
          ) : null}
          <MessageList
            items={thread.items}
            group={conversation.threadType === 'group'}
            hasNextPage={messages.hasNextPage}
            fetchingNext={messages.isFetchingNextPage}
            nextPageFailed={messages.isFetchNextPageError}
            onNextPage={messages.fetchNextPage}
            onReload={(message) => {
              if (shown.pages[0]?.items.some((m) => m.id === message.id)) {
                refreshNewestMessages(client, session.api(), id).catch(() => undefined);
              } else void messages.refetch();
            }}
            focusNoteId={focusNoteId}
            focusMessageId={focusMessageId}
            refreshing={messages.isFetching && !messages.isFetchingNextPage}
            onRefreshNewest={async (messageId) => {
              await refreshNewestMessages(client, session.api(), id);
              const cached = client.getQueryData<{ pages: MessagePage[] }>(INBOX_KEYS.messages(id));
              return !!cached?.pages.some((page) => page.items.some((m) => m.id === messageId));
            }}
            onDeleteNote={deleteNote.mutate}
            deletingNote={deleteNote.isPending}
          />
        </SendViewContext.Provider>
        {customer?.optedOut ? <OptOutLine /> : null}
        <Composer
          state={composerState}
          fromQueue={params.get('tab') === 'unassigned'}
          onSend={sendAndWatchQueue}
          needsReconnect={needsReconnect}
          onRefused={reloadDetail}
          accountName={conversation.channelAccount.displayName}
          canReconnect={!!me.data && can(me.data, 'channel.connect')}
          conversationId={id}
          branchName={conversation.branchName}
          queueHint={queueHint}
          queueNotice={queueNotice}
          onQueueNoticeClose={() => setQueueNotice(null)}
          onSaveNote={(body, mentionUserIds) => createNote.mutateAsync({ body, mentionUserIds })}
        />
      </section>
      {customer ? (
        <>
          <aside
            aria-label={t('conversation.info')}
            className="hidden overflow-y-auto border-l border-line bg-surface-raised min-[1101px]:block"
          >
            <CustomerPanel conversation={conversation} conversationId={id} />
          </aside>
          <Dialog open={infoOpen} onOpenChange={setInfoOpen} title={t('conversation.info')}>
            <CustomerPanel conversation={conversation} conversationId={id} />
          </Dialog>
        </>
      ) : null}
    </div>
  );
}

/** D14: once per newest inbound message, only while the tab is visible; outbound never counts. */
function useMarkReadWhenSeen(id: string, firstPage: MessagePage | undefined) {
  const { mutate } = useMarkRead(id);
  const marked = useRef<string | null>(null);
  const newestInbound = firstPage?.items.find((m) => m.direction === 'inbound')?.id ?? null;
  useEffect(() => {
    const check = () => {
      if (newestInbound === null || newestInbound === marked.current) return;
      if (document.visibilityState !== 'visible') return;
      marked.current = newestInbound;
      mutate();
    };
    check();
    document.addEventListener('visibilitychange', check);
    return () => document.removeEventListener('visibilitychange', check);
  }, [newestInbound, mutate]);
}
