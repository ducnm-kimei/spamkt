'use client';
// The composer (S2-17d; US-INB-06; brainstorm D11; wireframe inbox.md notes 13, 17, "Mobile: hội
// thoại"). Shown, locked or replaced from the server's flags only (composerStateOf); the API checks
// every send again. Enter sends, Shift+Enter is a new line, and Enter while an IME composes (Telex,
// VNI) does nothing. One POST at a time: a second click or Enter while it runs is ignored. The box
// is cleared as soon as the bubble shows: from then on the bubble holds the text, and its [Gửi lại]
// (same key) is the only retry, so a second Enter can never send the same text under a new key.
import { SEND_MESSAGE_TEXT_MAX } from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Eye, Send, TriangleAlert } from 'lucide-react';
import { useParams } from 'next/navigation';
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import type { components } from '@/lib/api/schema';
import { canSubmit, codePoints, COUNTER_FROM, type ComposerState } from '@/lib/inbox/model';
import { INBOX_KEYS, useChannelStatus } from '@/lib/inbox/queries';
import { cn } from '@/lib/utils';

type Detail = components['schemas']['ConversationDetailDto'];

/**
 * S2-17e: the open conversation's Zalo account is `degraded` (wireframe note 13). Display only:
 * sending stays enabled, the message waits in the account's queue. The detail is read from the
 * pane's own cache entry (cache subscription, never a request of its own).
 */
function useAccountDegraded(): boolean {
  const { id } = useParams();
  const queryClient = useQueryClient();
  const key = INBOX_KEYS.conversation(typeof id === 'string' ? id : '');
  // Read-only cache subscription: a second useQuery on this key would override the pane's queryFn.
  const detail = useSyncExternalStore(
    (notify) => queryClient.getQueryCache().subscribe(notify),
    () => queryClient.getQueryData<Detail>(key),
    () => undefined,
  );
  const status = useChannelStatus();
  const account = detail?.channelAccountId;
  return (
    account !== undefined &&
    (status.data ?? []).some((row) => row.channelAccountId === account && row.status === 'degraded')
  );
}

const BAR =
  'shrink-0 border-t border-line bg-surface-raised px-4 pt-2.5 pb-3 phone:px-3 phone:py-2';

export function Composer({
  state,
  fromQueue,
  onSend,
}: Readonly<{
  state: ComposerState;
  /** Opened from the "Chưa phân công" tab (wireframe note 17). */
  fromQueue: boolean;
  /** Shows the bubble at once; settles when the POST is over. */
  onSend: (text: string) => Promise<unknown>;
}>) {
  const t = useTranslations('inbox.composer');
  const format = useFormatter();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const fieldId = useId();
  const counterId = useId();
  const degraded = useAccountDegraded();

  // Grows with the text up to max-h-36 (about 6 lines), then scrolls.
  useEffect(() => {
    const el = fieldRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  if (state === 'read_only') {
    return (
      <div className={cn(BAR, 'flex flex-col gap-1 py-3 text-sm text-ink-muted')}>
        <p className="flex items-center gap-2">
          <Eye aria-hidden="true" className="size-4" />
          {t('readOnly')}
        </p>
        {fromQueue ? <p>{t('queue')}</p> : null}
      </div>
    );
  }

  const locked = state === 'removed';
  const count = codePoints(text);
  const over = count > SEND_MESSAGE_TEXT_MAX;
  const blocked = busy || locked || !canSubmit(text);

  const submit = async () => {
    if (busyRef.current || locked || !canSubmit(text)) return;
    busyRef.current = true;
    setBusy(true);
    const posting = onSend(text);
    setText('');
    await posting;
    busyRef.current = false;
    setBusy(false);
  };
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
    if (event.key !== 'Enter' || event.shiftKey || composing) return;
    event.preventDefault();
    void submit();
  };

  return (
    <form onSubmit={onSubmit} className={cn(BAR, 'flex flex-col gap-1')}>
      <div className="flex items-end gap-2 rounded-control border border-line bg-surface p-1 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-brand">
        <label htmlFor={fieldId} className="sr-only">
          {t('label')}
        </label>
        <textarea
          id={fieldId}
          ref={fieldRef}
          rows={1}
          value={text}
          disabled={locked}
          placeholder={t('placeholder')}
          aria-describedby={count > COUNTER_FROM ? counterId : undefined}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          className="max-h-36 min-h-10 min-w-0 flex-1 resize-none overflow-y-auto border-0 bg-transparent px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
        />
        <Button type="submit" size="icon" aria-label={t('send')} disabled={blocked}>
          <Send aria-hidden="true" className="size-5" />
        </Button>
      </div>
      {locked ? (
        <p className="text-sm text-ink-muted">
          <TriangleAlert aria-hidden="true" className="mr-1 inline-block size-4" /> {t('removed')}
        </p>
      ) : null}
      {degraded && !locked ? (
        <p className="text-xs text-ink-muted">
          <TriangleAlert aria-hidden="true" className="mr-1 inline-block size-4" /> {t('degraded')}
        </p>
      ) : null}
      {count > COUNTER_FROM ? (
        <p
          id={counterId}
          role="status"
          className={cn('text-right text-xs', over ? 'font-semibold text-ink' : 'text-ink-muted')}
        >
          {over ? <TriangleAlert aria-hidden="true" className="mr-1 inline-block size-4" /> : null}
          {t('counter', {
            count: format.number(count),
            max: format.number(SEND_MESSAGE_TEXT_MAX),
          })}
          {over ? ` · ${t('tooLong', { max: format.number(SEND_MESSAGE_TEXT_MAX) })}` : null}
        </p>
      ) : null}
      {!locked ? <p className="text-xs text-ink-muted phone:hidden">{t('hint')}</p> : null}
    </form>
  );
}
