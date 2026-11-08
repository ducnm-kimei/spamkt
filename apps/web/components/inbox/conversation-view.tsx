'use client';
// The open conversation (S2-17c; US-INB-02, -03, -05; wireframe inbox.md notes 8–12, 14–16,
// "Mobile: hội thoại"): header, messages and the customer panel. Every read is scoped by the API
// (CLAUDE.md invariant 2): another tenant's or an out-of-scope id is the same 404 as a missing one,
// and the screen says only "not found". The phone is shown exactly as the API returns it (masked
// without customer.phone.full). Phase d: the composer, [Gửi lại] and "Xong", shown only when the
// server says this viewer may send here (`canSend`); realtime comes in phase e.
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { Button, buttonVariants } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { ApiError } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useMe } from '@/lib/auth/use-me';
import { composerStateOf, withPendingSends, type MessagePage } from '@/lib/inbox/model';
import {
  refreshNewestMessages,
  useConversation,
  useMarkRead,
  useMessages,
  usePendingMediaPoll,
} from '@/lib/inbox/queries';
import { useMarkDone, useRetryMessage, useSendMessage } from '@/lib/inbox/send';
import { cn } from '@/lib/utils';
import { Composer } from './composer';
import { SendViewContext, type SendView } from './message-bubble';
import { MessageList } from './message-list';
import { SendActions } from './send-actions';

type Detail = components['schemas']['ConversationDetailDto'];
const SKELETON_ROWS = 6;

export function ConversationView({ id }: Readonly<{ id: string }>) {
  const t = useTranslations('inbox');
  const params = useSearchParams();
  const search = params.toString();
  const client = useQueryClient();
  const session = useAuthSession();
  const detail = useConversation(id);
  const messages = useMessages(id);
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
  const retryingId = retry.isPending ? retry.variables : undefined;
  const { sends, retryLocal, resendAsNew } = sender;
  const cached = messages.data?.pages;
  const shown = useMemo(() => withPendingSends(cached ?? [], sends), [cached, sends]);
  const { local } = shown;
  const sendView = useMemo<SendView>(() => {
    // No [Gửi lại] without chat.send here, nor once the Zalo account is gone.
    if (composerState !== 'editable') return { local };
    return {
      local,
      renderSendActions: (message, state) => (
        <SendActions
          message={message}
          state={state}
          retrying={retryingId === message.id}
          onRetry={retry.mutate}
          onRetryLocal={retryLocal}
          onResendAsNew={(text) => void resendAsNew(text)}
        />
      ),
    };
  }, [local, composerState, retryingId, retry.mutate, retryLocal, resendAsNew]);

  const failed = [detail, messages].find((q) => q.isError && !q.data);
  const status = failed?.error instanceof ApiError ? failed.error.status : null;
  if (status === 404) {
    return (
      <div className="flex flex-col items-center gap-3 p-6 text-center">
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
        <p role="alert" className="text-sm font-medium">
          {t('loadError')}
        </p>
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
          <li
            key={i}
            className={cn('h-10 w-2/3 rounded-lg bg-line/60', i % 2 === 1 && 'self-end')}
          />
        ))}
      </ul>
    );
  }

  const conversation = detail.data;
  const customer = conversation.threadType === 'user' ? conversation.customer : null;
  const name = conversation.name ?? t('unknownName');
  const account = conversation.channelAccount.displayName;
  return (
    <div className="flex min-h-0 flex-1">
      <section aria-label={name} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-2 border-b border-line px-3 py-2">
          <Link
            href={search ? `/hop-chat?${search}` : '/hop-chat'}
            aria-label={t('conversation.back')}
            className={cn(
              buttonVariants({ variant: 'ghost', size: 'icon' }),
              'hidden phone:inline-flex',
            )}
          >
            <span aria-hidden="true">←</span>
          </Link>
          <div className="min-w-0 flex-1">
            <h2 className="truncate font-semibold">
              {conversation.threadType === 'group' ? <span>{t('group')} </span> : null}
              {name}
            </h2>
            <p className="truncate text-xs text-ink-muted">
              {conversation.branchName}
              {account ? ` · ${t('conversation.zalo', { name: account })}` : null}
            </p>
          </div>
          {conversation.status === 'done' ? (
            <span className="shrink-0 text-xs text-ink-muted">
              <span aria-hidden="true">✓</span> {t('status.done')}
            </span>
          ) : conversation.canSend ? (
            <Button
              variant="outline"
              size="sm"
              aria-disabled={done.isPending}
              onClick={() => done.mutate()}
            >
              {t('conversation.done')}
            </Button>
          ) : null}
          {customer ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('conversation.info')}
              onClick={() => setInfoOpen(true)}
              className="lg:hidden"
            >
              <span aria-hidden="true">ⓘ</span>
            </Button>
          ) : null}
        </header>
        <SendViewContext.Provider value={sendView}>
          <MessageList
            pages={shown.pages}
            group={conversation.threadType === 'group'}
            hasNextPage={messages.hasNextPage}
            fetchingNext={messages.isFetchingNextPage}
            nextPageFailed={messages.isFetchNextPageError}
            onNextPage={messages.fetchNextPage}
            onReload={(index) => {
              if (index > 0) void messages.refetch();
              else refreshNewestMessages(client, session.api(), id).catch(() => undefined);
            }}
          />
        </SendViewContext.Provider>
        <Composer
          state={composerState}
          fromQueue={params.get('tab') === 'unassigned'}
          onSend={sender.send}
        />
      </section>
      {customer ? (
        <>
          <aside
            aria-label={t('conversation.info')}
            className="hidden w-72 shrink-0 border-l border-line p-4 lg:block"
          >
            <CustomerPanel conversation={conversation} />
          </aside>
          <Dialog open={infoOpen} onOpenChange={setInfoOpen} title={t('conversation.info')}>
            <CustomerPanel conversation={conversation} />
          </Dialog>
        </>
      ) : null}
    </div>
  );
}

function CustomerPanel({ conversation }: Readonly<{ conversation: Detail }>) {
  const t = useTranslations('inbox');
  const customer = conversation.customer;
  if (!customer) return null;
  const account = conversation.channelAccount.displayName;
  const fields: [string, string | null][] = [
    [t('customer.zaloName'), customer.displayName ?? conversation.name ?? t('unknownName')],
    [t('customer.primaryBranch'), customer.primaryBranchName],
    [t('customer.account'), account],
    [t('customer.phone'), customer.phone],
  ];
  return (
    <dl className="flex flex-col gap-3 text-sm">
      {fields.map(([label, value]) =>
        value === null ? null : (
          <div key={label}>
            <dt className="text-xs text-ink-muted">{label}</dt>
            <dd className="break-words">{value}</dd>
          </div>
        ),
      )}
    </dl>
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
