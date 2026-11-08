'use client';
// [Gửi lại] under a staff message (S2-17d; brainstorm D9; wireframe inbox.md note 10). Shown only
// when the viewer may send here; the calls themselves live in lib/inbox/send.ts.
// - failed with a retryable error: the same message is queued again (POST /messages/{id}/retry);
// - failed before the API took it (network, 5xx): POST again with the same key;
// - `unknown`: it may have reached the customer, so only after a confirmation, as a new message.
import type { InboxMessage } from '@spamkt/shared';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import type { SendState } from '@/lib/inbox/model';

const dot = <span aria-hidden="true">·</span>;

export function SendActions({
  message,
  state,
  retrying,
  onRetry,
  onRetryLocal,
  onResendAsNew,
}: Readonly<{
  message: InboxMessage;
  state: SendState | null;
  retrying: boolean;
  onRetry: (messageId: string) => void;
  onRetryLocal: (key: string) => void;
  onResendAsNew: (text: string) => void;
}>) {
  const t = useTranslations('inbox.send');
  const [confirming, setConfirming] = useState(false);
  const text = message.text;
  const key = message.externalMessageId ?? message.id;

  let action: (() => void) | null = null;
  if (state === 'failed_retryable') action = () => onRetry(message.id);
  else if (state === 'failed_local') action = () => onRetryLocal(key);
  else if (state === 'unknown' && text) action = () => setConfirming(true);
  if (!action) return null;

  return (
    <>
      {dot}
      <button
        type="button"
        aria-disabled={retrying || undefined}
        onClick={retrying ? undefined : action}
        className="inline-flex min-h-11 items-center rounded-sm px-1 font-medium text-brand underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
      >
        {t('retry')}
      </button>
      {state === 'unknown' && text ? (
        <ConfirmDialog
          open={confirming}
          title={t('confirmTitle')}
          body={t('confirmBody')}
          confirmLabel={t('confirmNew')}
          onConfirm={() => {
            setConfirming(false);
            onResendAsNew(text);
          }}
          onClose={() => setConfirming(false)}
        />
      ) : null}
    </>
  );
}
