'use client';
// The composer (S2-17d; US-INB-06; brainstorm D11; wireframe inbox.md notes 13, 17, "Mobile: hội
// thoại"). Shown, locked or replaced from the server's flags only (composerStateOf); the API checks
// every send again. Enter sends, Shift+Enter is a new line, and Enter while an IME composes (Telex,
// VNI) does nothing. One POST at a time: a second click or Enter while it runs is ignored. The box
// is cleared as soon as the bubble shows: from then on the bubble holds the text, and its [Gửi lại]
// (same key) is the only retry, so a second Enter can never send the same text under a new key.
// S3-17f (US-INB-11, -12; brainstorm §3.6; invariants 2, 6, 7): the "Nội bộ" mode saves a note
// through `onSaveNote` only (never `onSend`); on a failure the text stays and nothing of it is
// logged or toasted. The textarea is the ARIA combobox of the @ suggestions, which come from the API.
// S3-17g (US-INB-13; brainstorm §3.7; invariant 6): "Tin mẫu" only inserts the server-rendered text
// at the caret (a send stays `onSend`); `queueHint` and `queueNotice` are display flags from the
// assignee list, set by the conversation view.
import {
  CHAT_NOTE_ERROR_CODES,
  SEND_IMAGE_MIME_TYPES,
  SEND_MESSAGE_TEXT_MAX,
} from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import {
  Eye,
  ImagePlus,
  MessageSquareText,
  Send,
  StickyNote,
  TriangleAlert,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import {
  activeMentionQuery,
  canSubmit,
  codePoints,
  COUNTER_FROM,
  insertMention,
  mentionIdsIn,
  validateImageInput,
  type ComposerState,
  type ImageInputError,
} from '@/lib/inbox/model';
import { INBOX_KEYS, useChannelStatus } from '@/lib/inbox/queries';
import { useMentionable } from '@/lib/inbox/notes';
import { cn } from '@/lib/utils';
import { MentionPicker, mentionOptionId, type MentionCandidate } from './mention-picker';
import { QuickReplyPicker } from './quick-reply-picker';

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

const MENTION_DEBOUNCE_MS = 250;

export function Composer({
  state,
  fromQueue,
  conversationId,
  onSend,
  needsReconnect,
  onRefused,
  accountName,
  canReconnect,
  onSaveNote,
  branchName,
  queueHint,
  queueNotice,
  onQueueNoticeClose,
}: Readonly<{
  state: ComposerState;
  /** Opened from the "Chưa phân công" tab (wireframe note 17). */
  fromQueue: boolean;
  /** Shows the bubble(s) at once; settles when the POST(s) are over. The image, when present, goes first. */
  onSend: (
    text: string,
    image?: File,
  ) => Promise<{ restoreText: boolean; restoreImage: boolean } | undefined>;
  /** The Zalo session needs a new QR scan: a reply is refused with an explanation; notes work. */
  needsReconnect: boolean;
  onRefused: () => void;
  accountName: string | null;
  /** The viewer holds channel.connect: offer the way to the Kênh Zalo page. */
  canReconnect: boolean;
  /** The open conversation (the @ suggestions are asked for it). */
  conversationId: string;
  /** Saves an internal note; rejects with the ApiError, so the composer keeps the text. */
  onSaveNote: (body: string, mentionUserIds: string[]) => Promise<unknown>;
  /** The conversation's branch: the quick-reply group after "Toàn spa". */
  branchName: string;
  /** No sale yet: the first reply makes the sender the customer's assignee. */
  queueHint: boolean;
  /** After a send: another person became the customer's sale first. */
  queueNotice: 'lost' | null;
  onQueueNoticeClose: () => void;
}>) {
  const t = useTranslations('inbox.composer');
  const tq = useTranslations('inbox.quickReplies');
  const common = useTranslations('common');
  const format = useFormatter();
  // Two drafts, one per mode: a note's text can never reach the send route (invariant 6, 7).
  const [replyText, setReplyText] = useState('');
  const [noteText, setNoteText] = useState('');
  const [image, setImage] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [imageError, setImageError] = useState<ImageInputError | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const imagePickerRef = useRef<HTMLInputElement>(null);
  const fieldId = useId();
  const counterId = useId();
  const degraded = useAccountDegraded();
  const { toast } = useToast();
  const listId = useId();
  const [mode, setMode] = useState<'reply' | 'note'>('reply');
  const [caret, setCaret] = useState(0);
  const [picked, setPicked] = useState<MentionCandidate[]>([]);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const [settled, setSettled] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<'mention' | 'other' | null>(null);
  const pendingCaret = useRef<number | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const refocus = useRef(false);

  const noting = mode === 'note' && state === 'editable';
  const text = noting ? noteText : replyText;
  const setText = noting ? setNoteText : setReplyText;
  const active = noting ? activeMentionQuery(text, caret) : null;
  const open = active !== null && dismissedAt !== active.start;
  const activeQuery = active?.query ?? null;
  // The query is set 250 ms after the last keystroke; one request per settled query.
  useEffect(() => {
    if (activeQuery === null) {
      setSettled(null);
      return;
    }
    const timer = setTimeout(() => setSettled(activeQuery), MENTION_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [activeQuery]);
  const asked = open && settled === activeQuery;
  const mentionable = useMentionable(conversationId, settled ?? '', asked);
  const pickerStatus =
    !asked || mentionable.isPending ? 'loading' : mentionable.isError ? 'error' : 'ready';
  const candidates = pickerStatus === 'ready' ? (mentionable.data?.items ?? []) : [];
  const current = Math.min(index, Math.max(candidates.length - 1, 0));
  const listed = open && candidates.length > 0;

  // After a quick reply is inserted the dialog closes (the browser returns focus to its opener):
  // the box takes the focus back once that is done.
  useEffect(() => {
    if (pickerOpen || !refocus.current) return;
    refocus.current = false;
    fieldRef.current?.focus();
  }, [pickerOpen]);

  // Grows with the text up to max-h-36 (about 6 lines), then scrolls.
  useEffect(() => {
    const el = fieldRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  // Local preview of the picked image; revoked when replaced or removed.
  useEffect(() => {
    if (!image) {
      setImagePreview(null);
      return;
    }
    if (typeof URL.createObjectURL !== 'function') {
      setImagePreview(null);
      return;
    }
    const url = URL.createObjectURL(image);
    setImagePreview(url);
    return () => URL.revokeObjectURL(url);
  }, [image]);
  // Puts the caret after an inserted `@Tên ` once the new text is in the field.
  useEffect(() => {
    if (pendingCaret.current === null) return;
    fieldRef.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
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
  const isNote = noting;
  const refusing = needsReconnect && !isNote && !locked;
  const count = codePoints(text);
  const over = count > SEND_MESSAGE_TEXT_MAX;
  const textValid = text.trim() === '' ? image !== null : canSubmit(text);
  // An invalid pick clears `image` and only shows an alert; it must not block typing/sending text.
  const blocked = busy || locked || (isNote ? !canSubmit(text) : !textValid);

  const submit = async () => {
    if (noting || busyRef.current || locked) return;
    // The draft stays; the toast says why nothing was sent.
    if (needsReconnect) {
      toast({ title: t('disconnected', { name: accountName ?? '' }), kind: 'error' });
      // The flag may be stale (not every viewer gets the status event): ask again.
      onRefused();
      return;
    }
    if (!textValid) return;
    busyRef.current = true;
    setBusy(true);
    const body = text;
    const picture = image;
    const posting = onSend(text, image ?? undefined);
    setText('');
    setImage(null);
    setImageError(null);
    const refused = await posting;
    // Whatever was typed meanwhile stays, after the refused text: neither is lost.
    if (refused?.restoreText) setReplyText((now) => (now ? `${body}\n${now}` : body));
    if (refused?.restoreImage) setImage((now) => now ?? picture);
    busyRef.current = false;
    setBusy(false);
  };
  const saveNote = async () => {
    if (!noting || busyRef.current || !canSubmit(text)) return;
    busyRef.current = true;
    setBusy(true);
    setNoteError(null);
    const body = text;
    try {
      await onSaveNote(body, mentionIdsIn(body, picked));
      setNoteText((now) => (now === body ? '' : now));
      setPicked([]);
      setCaret(0);
      setDismissedAt(null);
    } catch (error) {
      const refused =
        error instanceof ApiError &&
        error.status === 422 &&
        error.code === CHAT_NOTE_ERROR_CODES.MENTION_NOT_ALLOWED;
      setNoteError(refused ? 'mention' : 'other');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void (isNote ? saveNote() : submit());
  };
  const changeMode = (value: 'reply' | 'note') => {
    setMode(value);
    setNoteError(null);
    setDismissedAt(null);
    setIndex(0);
    setCaret(0);
  };
  /** Inserts the server's text at the caret (or over the selection); never sends it. */
  const insertQuickReply = (inserted: string) => {
    const el = fieldRef.current;
    const from = el?.selectionStart ?? replyText.length;
    const to = el?.selectionEnd ?? from;
    pendingCaret.current = from + inserted.length;
    refocus.current = true;
    setReplyText((now) => now.slice(0, from) + inserted + now.slice(to));
    setCaret(from + inserted.length);
  };
  const pick = (person: MentionCandidate) => {
    if (!active) return;
    const next = insertMention(text, active.start, caret, person.name);
    pendingCaret.current = next.caret;
    setText(next.text);
    setCaret(next.caret);
    setPicked((list) => [...list.filter((p) => p.userId !== person.userId), person]);
    setDismissedAt(active.start);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
    if (composing) return;
    if (active && open && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setDismissedAt(active.start);
      return;
    }
    if (listed && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : candidates.length - 1;
      setIndex((current + step) % candidates.length);
      return;
    }
    const chosen = candidates[current];
    if (listed && chosen && (event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
      event.preventDefault();
      pick(chosen);
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    void (isNote ? saveNote() : submit());
  };
  const onChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const { value, selectionStart } = event.target;
    setText(value);
    setCaret(selectionStart);
    setIndex(0);
    setNoteError(null);
    if (!activeMentionQuery(value, selectionStart)) setDismissedAt(null);
  };
  const onPickImage = (event: ChangeEvent<HTMLInputElement>) => {
    const next = event.target.files?.[0];
    event.target.value = '';
    if (!next) return;
    const reason = validateImageInput(next);
    setImageError(reason);
    setImage(reason === null ? next : null);
  };

  return (
    <>
      <form onSubmit={onSubmit} className={cn(BAR, 'relative flex flex-col gap-1')}>
        {state === 'editable' ? (
          <div className="flex gap-1">
            <div role="group" aria-label={t('modes')} className="flex gap-1">
              {(['reply', 'note'] as const).map((value) => (
                <Button
                  key={value}
                  type="button"
                  size="sm"
                  variant={mode === value ? 'default' : 'ghost'}
                  aria-pressed={mode === value}
                  className="min-h-11"
                  onClick={() => changeMode(value)}
                >
                  {value === 'note' ? <StickyNote aria-hidden="true" /> : null}
                  {t(value === 'note' ? 'modeNote' : 'modeReply')}
                </Button>
              ))}
            </div>
            {!isNote ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-haspopup="dialog"
                className="ml-auto min-h-11"
                onClick={() => setPickerOpen(true)}
              >
                <MessageSquareText aria-hidden="true" />
                {tq('open')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {queueNotice === 'lost' ? (
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <Notice tone="warning" live>
                {t('queueLost')}
              </Notice>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={common('dismiss')}
              onClick={onQueueNoticeClose}
            >
              <X aria-hidden="true" className="size-5" />
            </Button>
          </div>
        ) : null}
        {queueHint && !isNote ? <p className="text-xs text-ink-muted">{t('queueHint')}</p> : null}
        {open && active ? (
          <MentionPicker
            id={listId}
            status={pickerStatus}
            items={candidates}
            activeIndex={current}
            onPick={pick}
          />
        ) : null}
        {!isNote && image ? (
          <div className="flex items-center gap-2">
            {imagePreview ? (
              <img
                src={imagePreview}
                alt={t('imagePreview')}
                className="max-h-20 max-w-20 rounded-md"
              />
            ) : null}
            <span className="min-w-0 flex-1 truncate text-xs text-ink-muted">{image.name}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setImage(null);
                setImageError(null);
              }}
            >
              {t('removeImage')}
            </Button>
          </div>
        ) : null}
        {!isNote && imageError ? (
          <p role="alert" className="text-sm text-ink">
            <TriangleAlert aria-hidden="true" className="mr-1 inline-block size-4" />{' '}
            {t(`imageErrors.${imageError}`)}
          </p>
        ) : null}
        <div
          className={cn(
            'flex items-end gap-2 rounded-control border border-line p-1 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-brand',
            isNote ? 'bg-warning-soft' : 'bg-surface',
          )}
        >
          <label htmlFor={fieldId} className="sr-only">
            {t('label')}
          </label>
          <textarea
            id={fieldId}
            ref={fieldRef}
            rows={1}
            value={text}
            disabled={locked}
            placeholder={t(isNote ? 'notePlaceholder' : 'placeholder')}
            aria-describedby={count > COUNTER_FROM ? counterId : undefined}
            role={active ? 'combobox' : undefined}
            aria-autocomplete={active ? 'list' : undefined}
            aria-haspopup={active ? 'listbox' : undefined}
            aria-expanded={active ? open : undefined}
            aria-controls={listed ? listId : undefined}
            aria-activedescendant={listed ? mentionOptionId(listId, current) : undefined}
            onChange={onChange}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
            className="max-h-36 min-h-10 min-w-0 flex-1 resize-none overflow-y-auto border-0 bg-transparent px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
          />
          {!isNote ? (
            <>
              <input
                ref={imagePickerRef}
                type="file"
                className="hidden"
                accept={SEND_IMAGE_MIME_TYPES.join(',')}
                aria-label={t('image')}
                onChange={onPickImage}
              />
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={t('image')}
                disabled={busy || locked}
                onClick={() => imagePickerRef.current?.click()}
              >
                <ImagePlus aria-hidden="true" className="size-5" />
              </Button>
            </>
          ) : null}
          <Button
            type="submit"
            size="icon"
            aria-label={t(isNote ? 'saveNote' : 'send')}
            // Never inert while disconnected: the press is what says why nothing is sent.
            disabled={refusing ? false : blocked}
            className={refusing ? 'opacity-50' : undefined}
          >
            {isNote ? (
              <StickyNote aria-hidden="true" className="size-5" />
            ) : (
              <Send aria-hidden="true" className="size-5" />
            )}
          </Button>
        </div>
        {noteError === 'mention' ? (
          <p role="alert" className="text-sm text-ink">
            <TriangleAlert aria-hidden="true" className="mr-1 inline-block size-4" />{' '}
            {t('mentionNotAllowed')}
          </p>
        ) : null}
        {noteError === 'other' ? (
          <p role="alert" className="flex items-center gap-2 text-sm text-ink">
            <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
            <span>{t('noteSaveError')}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void saveNote()}
            >
              {t('noteRetry')}
            </Button>
          </p>
        ) : null}
        {locked ? (
          <p className="text-sm text-ink-muted">
            <TriangleAlert aria-hidden="true" className="mr-1 inline-block size-4" /> {t('removed')}
          </p>
        ) : null}
        {needsReconnect && !locked && !isNote ? (
          <Notice tone="warning" live>
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="min-w-0 flex-1">
                {t('disconnected', { name: accountName ?? '' })}{' '}
                {canReconnect ? null : t('askReconnect')}
              </span>
              {canReconnect ? (
                <Link href="/cai-dat/kenh-zalo" className="font-medium text-brand underline">
                  {t('openChannel')}
                </Link>
              ) : null}
            </span>
          </Notice>
        ) : null}
        {degraded && !needsReconnect && !locked && !isNote ? (
          <p className="text-xs text-ink-muted">
            <TriangleAlert aria-hidden="true" className="mr-1 inline-block size-4" />{' '}
            {t('degraded')}
          </p>
        ) : null}
        {count > COUNTER_FROM ? (
          <p
            id={counterId}
            role="status"
            className={cn('text-right text-xs', over ? 'font-semibold text-ink' : 'text-ink-muted')}
          >
            {over ? (
              <TriangleAlert aria-hidden="true" className="mr-1 inline-block size-4" />
            ) : null}
            {t('counter', {
              count: format.number(count),
              max: format.number(SEND_MESSAGE_TEXT_MAX),
            })}
            {over ? ` · ${t('tooLong', { max: format.number(SEND_MESSAGE_TEXT_MAX) })}` : null}
          </p>
        ) : null}
        {!locked && !isNote ? (
          <p className="text-xs text-ink-muted phone:hidden">{t('hint')}</p>
        ) : null}
      </form>
      {/* Outside the form: Enter in its search box must never submit the composer. */}
      {state === 'editable' ? (
        <QuickReplyPicker
          open={pickerOpen}
          onClose={() => setPickerOpen(false)}
          conversationId={conversationId}
          branchName={branchName}
          onPick={insertQuickReply}
        />
      ) : null}
    </>
  );
}
