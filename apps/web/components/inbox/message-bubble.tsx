'use client';
// One message (S2-17c; brainstorm D9; wireframe inbox.md notes 10–12). The text is a React text
// node (never HTML); a recalled message shows only the fixed sentence (Q-10); a send state is a
// glyph plus words, never a raw error code. Display only: retry arrives in phase d through
// `renderSendActions`.
import type { InboxMessage } from '@spamkt/shared';
import type { ReactNode } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { failureKey, messageLabelOf, sendStateOf, type SendState } from '@/lib/inbox/model';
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

export function MessageBubble({
  message,
  group,
  onReload,
  renderSendActions,
}: Readonly<{
  message: InboxMessage;
  /** A Zalo group: an inbound message starts with its sender's name. */
  group: boolean;
  /** Reloads the page holding this message (an attachment failed or its link expired). */
  onReload: () => void;
  renderSendActions?: (message: InboxMessage) => ReactNode;
}>) {
  const t = useTranslations('inbox.message');
  const format = useFormatter();
  const outbound = message.direction === 'outbound';
  const label = messageLabelOf(message);
  const state = sendStateOf(message);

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
            {message.text ? (
              <p className="break-words whitespace-pre-wrap">{message.text}</p>
            ) : null}
            {message.attachments.map((a) => (
              <AttachmentView key={a.id} attachment={a} onReload={onReload} />
            ))}
          </>
        )}
        <p className="flex flex-wrap items-center gap-x-1 text-xs text-ink-muted">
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
          {outbound && renderSendActions ? renderSendActions(message) : null}
        </p>
        {state === 'failed_final' ? (
          <p className="text-xs">{t(`failure.${failureKey(message.sendError)}`)}</p>
        ) : null}
      </div>
    </div>
  );
}
