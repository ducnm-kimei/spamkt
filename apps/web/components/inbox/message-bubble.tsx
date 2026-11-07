'use client';
// One message (S2-17c; brainstorm D9; wireframe inbox.md notes 10–12). The text is a React text
// node (never HTML); a recalled message shows only the fixed sentence (Q-10); a send state is a
// glyph plus words, never a raw error code. Phase d: the web's own sends and [Gửi lại] come through
// SendViewContext, given by the conversation view, so the virtual list in between stays as it is.
import type { InboxMessage } from '@spamkt/shared';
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

const STATE: Record<SendState, { glyph: string; key: 'sending' | 'sent' | 'failed' | 'unknown' }> =
  {
    sending: { glyph: '⏳', key: 'sending' },
    queued: { glyph: '⏳', key: 'sending' },
    sent: { glyph: '✓', key: 'sent' },
    failed_retryable: { glyph: '⚠', key: 'failed' },
    failed_final: { glyph: '⚠', key: 'failed' },
    failed_local: { glyph: '⚠', key: 'failed' },
    unknown: { glyph: '?', key: 'unknown' },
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
  /** The web's own sends by key (`externalMessageId`). */
  readonly local: ReadonlyMap<string, LocalSendState>;
  /** Only when the viewer may send in this conversation. */
  readonly renderSendActions?: (message: InboxMessage, state: SendState | null) => ReactNode;
}
export const SendViewContext = createContext<SendView>({ local: new Map() });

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
  const link = message.contentKind === 'link' ? safeLink(message.linkUrl) : null;

  return (
    <div className={cn('flex px-3 py-1', outbound ? 'justify-end' : 'justify-start')}>
      <div
        data-slot="message"
        className={cn(
          'flex max-w-[85%] min-w-0 flex-col gap-1 rounded-lg border px-3 py-2 text-sm text-ink',
          outbound ? 'border-brand/30 bg-brand/10' : 'border-line bg-surface-raised',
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
                className="break-all text-brand underline underline-offset-2"
              >
                {link}
              </a>
            ) : null}
            {message.contentKind === 'sticker' ? (
              // A sticker has no file of its own (catalogue ids only): a label, no attachment.
              <p className="text-ink-muted italic">{t('sticker')}</p>
            ) : (
              message.attachments.map((a) => (
                <AttachmentView key={a.id} attachment={a} onReload={onReload} />
              ))
            )}
          </>
        )}
        <div className="flex flex-wrap items-center gap-x-1 text-xs text-ink-muted">
          {label === 'other_device' || label === 'campaign' ? (
            <>
              <span>{t(label === 'campaign' ? 'campaign' : 'otherDevice')}</span>
              {dot}
            </>
          ) : null}
          {outbound && message.sentBy ? (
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
              <span aria-hidden="true">{STATE[state].glyph}</span>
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
