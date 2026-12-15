'use client';
// One message (S2-17c; brainstorm D9; wireframe inbox.md notes 10–12). The text is a React text
// node (never HTML); recalled content needs a separate audited reveal (Q-10); a send state is a
// decorative icon plus words, never a raw error code. Phase d: the web's own sends and [Gửi lại] come through
// SendViewContext, given by the conversation view, so the virtual list in between stays as it is.
import type { InboxMessage } from '@spamkt/shared';
import { Check, CircleHelp, Clock, TriangleAlert, type LucideIcon } from 'lucide-react';
import { createContext, useContext, type ReactNode } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import {
  failureKey,
  messageLabelOf,
  sendStateOf,
  type LocalSendState,
  type SendState,
} from '@/lib/inbox/model';
import { cn } from '@/lib/utils';
import { AttachmentView } from './attachment-view';
import { RecalledContent } from './recalled-content';

const STATE: Record<
  SendState,
  { icon: LucideIcon; key: 'sending' | 'sent' | 'failed' | 'unknown' }
> = {
  sending: { icon: Clock, key: 'sending' },
  queued: { icon: Clock, key: 'sending' },
  sent: { icon: Check, key: 'sent' },
  failed_retryable: { icon: TriangleAlert, key: 'failed' },
  failed_final: { icon: TriangleAlert, key: 'failed' },
  failed_local: { icon: TriangleAlert, key: 'failed' },
  unknown: { icon: CircleHelp, key: 'unknown' },
};
const dot = <span aria-hidden="true">·</span>;
/** Only an absolute http(s) address becomes a link (the API checks it too); anything else: none. */
// new URL, not URL.parse: the PWA supports Safari 16.4, which has no URL.parse.
function safeLink(url: string | undefined): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
}

export interface SendView {
  readonly conversationId?: string;
  readonly canViewRecalled?: boolean;
  /** The web's own sends by key (`externalMessageId`). */
  readonly local: ReadonlyMap<string, LocalSendState>;
  /** Only when the viewer may send in this conversation. */
  readonly renderSendActions?: (message: InboxMessage, state: SendState | null) => ReactNode;
}
export const SendViewContext = createContext<SendView>({
  local: new Map(),
  canViewRecalled: false,
});

export function MessageBubble({
  message,
  group,
  onReload,
}: Readonly<{
  message: InboxMessage;
  /** A Zalo group: an inbound message starts with its sender's name. */
  group: boolean;
  /** Reloads the page holding this message (an attachment failed or its link expired). */
  onReload: () => void;
}>) {
  const t = useTranslations('inbox.message');
  const format = useFormatter();
  const outbound = message.direction === 'outbound';
  const label = messageLabelOf(message);
  const view = useContext(SendViewContext);
  const state = sendStateOf(message, view.local.get(message.externalMessageId ?? message.id));
  const Icon = state ? STATE[state].icon : null;
  const link = message.contentKind === 'link' ? safeLink(message.linkUrl) : null;
  // A sticker draws its stored image; until resolved or without one it keeps the label fallback.
  const stickerImages =
    message.contentKind === 'sticker'
      ? message.attachments.filter((a) => a.status === 'stored' && a.url !== null)
      : [];

  return (
    <div className={cn('flex px-4 py-1.5', outbound ? 'justify-end' : 'justify-start')}>
      <div
        data-slot="message"
        className={cn(
          'flex max-w-[85%] min-w-0 flex-col gap-1',
          outbound ? 'items-end' : 'items-start',
        )}
      >
        <div
          className={cn(
            'border px-4 py-3 text-sm leading-relaxed',
            outbound
              ? 'rounded-[14px_2px_14px_14px] border-brand-soft bg-brand-soft text-brand-deep'
              : 'rounded-[2px_14px_14px_14px] border-line bg-surface-raised text-ink',
          )}
        >
          {group && !outbound && message.senderName ? (
            <p className="text-xs font-semibold">{message.senderName}</p>
          ) : null}
          {label === 'recalled' || label === 'unsupported' ? (
            <p className="text-ink-muted italic">{t(label)}</p>
          ) : (
            <>
              {message.text && message.text !== link ? (
                <p className="break-words whitespace-pre-wrap">{message.text}</p>
              ) : null}
              {link ? (
                <a
                  href={link}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn(
                    'break-all underline underline-offset-2',
                    outbound ? 'text-brand-deep' : 'text-brand',
                  )}
                >
                  {link}
                </a>
              ) : null}
              {message.contentKind === 'sticker' && stickerImages.length === 0 ? (
                // A sticker whose image was never resolved/downloaded keeps a text fallback.
                <p className="text-ink-muted italic">{t('sticker')}</p>
              ) : (
                (message.contentKind === 'sticker' ? stickerImages : message.attachments).map(
                  (a) => (
                    <AttachmentView
                      key={a.id}
                      attachment={a}
                      onReload={onReload}
                      sticker={message.contentKind === 'sticker'}
                    />
                  ),
                )
              )}
            </>
          )}
          {label === 'recalled' && view.canViewRecalled && view.conversationId ? (
            <RecalledContent
              key={`${view.conversationId}:${message.id}`}
              conversationId={view.conversationId}
              messageId={message.id}
            />
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-1 px-1 text-xs text-ink-muted">
          {message.origin === 'system' ? (
            <>
              <span>{t('system')}</span>
              {dot}
            </>
          ) : null}
          {label === 'other_device' || label === 'campaign' ? (
            <>
              <span>{t(label === 'campaign' ? 'campaign' : 'otherDevice')}</span>
              {dot}
            </>
          ) : null}
          {outbound && message.origin !== 'system' && message.sentBy ? (
            <>
              <span>{message.sentBy.name}</span>
              {dot}
            </>
          ) : null}
          <time dateTime={message.sentAt}>
            {format.dateTime(new Date(message.sentAt), { timeStyle: 'short' })}
          </time>
          {state ? (
            <>
              {dot}
              {Icon ? <Icon aria-hidden="true" className="size-3.5" /> : null}
              <span>{t(`state.${STATE[state].key}`)}</span>
            </>
          ) : null}
          {outbound && view.renderSendActions ? view.renderSendActions(message, state) : null}
        </div>
        {state === 'failed_final' ? (
          <p className="text-xs">{t(`failure.${failureKey(message.sendError)}`)}</p>
        ) : null}
      </div>
    </div>
  );
}
