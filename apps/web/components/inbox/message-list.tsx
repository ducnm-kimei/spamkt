'use client';
// The messages of one conversation (S2-17c; brainstorm D8; wireframe inbox.md note 9): a reverse
// virtual list, oldest at the top, newest at the bottom, rows measured as they render. Opening
// scrolls to the bottom; near the top the next (older) page is read and the first visible row is
// kept in place when it lands (the virtualizer's `anchorTo: 'end'` remembers that row's key and
// offset and restores them in the same update as the new rows, so no frame shows the jump); a new
// message while away from the bottom shows "Tin mới ↓". S3-17e (US-INB-11; brainstorm §3.5):
// internal notes are rows of the same list (centred, by time), and `focusNoteId` (a mention
// notification's `?note=`) scrolls once to that note's row.
import type { InboxMessage, InternalNote } from '@spamkt/shared';
import { useVirtualizer } from '@tanstack/react-virtual';
import { LoaderCircle } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import type { ThreadItem } from '@/lib/inbox/model';
import { MessageBubble } from './message-bubble';
import { NoteBubble } from './note-bubble';

const ESTIMATE = 72;
const OVERSCAN = 6;
/** Read older messages once the top is this close (px). */
const NEAR_TOP = 200;
/** Older pages read, at most, to find a linked message (each may be audited server side). */
const MAX_FOCUS_PAGES = 20;
/** Closer than this to the bottom counts as "at the bottom" (px). */
const NEAR_BOTTOM = 120;

type Row =
  | { kind: 'history'; key: string }
  | { kind: 'day'; key: string; date: Date }
  | { kind: 'message'; key: string; message: InboxMessage }
  | { kind: 'note'; key: string; note: InternalNote };

export function MessageList({
  items,
  group,
  hasNextPage,
  fetchingNext,
  nextPageFailed,
  onNextPage,
  onReload,
  focusNoteId,
  focusMessageId,
  refreshing,
  onRefreshNewest,
  onDeleteNote,
  deletingNote,
}: Readonly<{
  /** Messages and notes by time, newest first (threadItemsOf). */
  items: readonly ThreadItem[];
  group: boolean;
  hasNextPage: boolean;
  fetchingNext: boolean;
  nextPageFailed: boolean;
  onNextPage: () => PromiseLike<unknown>;
  /** Reloads the page that holds this message. */
  onReload: (message: InboxMessage) => void;
  focusNoteId?: string;
  /** Scrolls once to this message, reading older pages until it is there. */
  focusMessageId?: string | undefined;
  /** A read other than an older page is in flight (paging now would cancel it). */
  refreshing: boolean;
  /** Reads the newest page (a cached thread may not have the linked message yet); resolves
   * whether the cache now holds it. */
  onRefreshNewest: (messageId: string) => Promise<boolean>;
  onDeleteNote: (noteId: string) => void;
  deletingNote: boolean;
}>) {
  const t = useTranslations('inbox.conversation');
  const format = useFormatter();
  const scrollRef = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const atBottom = useRef(true);
  const [showNew, setShowNew] = useState(false);

  const rows = useMemo(() => {
    const dayOf = (date: Date) => format.dateTime(date, { dateStyle: 'short' });
    const out: Row[] = hasNextPage ? [] : [{ kind: 'history', key: 'history' }];
    let day = '';
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (!item) continue;
      const date = new Date(item.kind === 'message' ? item.message.sentAt : item.note.createdAt);
      const current = dayOf(date);
      if (current !== day) out.push({ kind: 'day', key: `day-${current}`, date });
      day = current;
      if (item.kind === 'note') {
        out.push({ kind: 'note', key: `note-${item.note.id}`, note: item.note });
      } else {
        const { message } = item;
        out.push({ kind: 'message', key: message.externalMessageId ?? message.id, message });
      }
    }
    return out;
  }, [items, hasNextPage, format]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATE,
    overscan: OVERSCAN,
    getItemKey: (index) => rows[index]?.key ?? index,
    anchorTo: 'end',
  });
  const lastIndex = rows.length - 1;
  const newestKey = rows[lastIndex]?.key ?? null;
  const toBottom = () => {
    if (lastIndex >= 0) virtualizer.scrollToIndex(lastIndex, { align: 'end' });
    atBottom.current = true;
    setShowNew(false);
  };

  // Open at the bottom; afterwards a new newest message follows only a reader already there.
  const asking = useRef(false);
  const seenNewest = useRef<string | null>(null);
  useEffect(() => {
    if (newestKey === null || newestKey === seenNewest.current) return;
    const first = seenNewest.current === null;
    seenNewest.current = newestKey;
    // A link to one message opens there, not at the bottom.
    if (first && focusMessageId) atBottom.current = false;
    else if (first || atBottom.current) toBottom();
    else setShowNew(true);
    opened.current = true;
  }, [newestKey]); // only when the newest message changes

  // A mention notification opens the thread at its note: once, when that row exists.
  const focused = useRef<string | null>(null);
  useEffect(() => {
    if (!focusNoteId || focused.current === focusNoteId) return;
    const index = rows.findIndex((row) => row.kind === 'note' && row.note.id === focusNoteId);
    if (index < 0) return;
    focused.current = focusNoteId;
    virtualizer.scrollToIndex(index, { align: 'center' });
  }, [rows, focusNoteId]); // scrolls once per note id (guarded by focused ref)

  // The linked message: centred (what it answers stays above it) and marked. If it is not loaded,
  // read the newest page first (the cache may predate it), then a bounded number of older ones.
  const reached = useRef<string | null>(null);
  const asked = useRef<string | null>(null);
  const olderReads = useRef(0);
  // The answer of that read: the rows it brought may render only after it resolves.
  const [newest, setNewest] = useState<{ id: string; found: boolean } | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  useEffect(() => {
    if (!focusMessageId || reached.current === focusMessageId) return;
    const index = rows.findIndex(
      (row) => row.kind === 'message' && row.message.id === focusMessageId,
    );
    if (index >= 0) {
      reached.current = focusMessageId;
      const el = scrollRef.current;
      // A thread too short to scroll sends no scroll event: the reader stays "at the bottom".
      atBottom.current = !!el && el.scrollHeight - el.clientHeight <= NEAR_BOTTOM;
      if (atBottom.current) setShowNew(false);
      setMissing(null);
      virtualizer.scrollToIndex(index, { align: 'center' });
    } else if (asked.current !== focusMessageId) {
      asked.current = focusMessageId;
      olderReads.current = 0;
      void onRefreshNewest(focusMessageId)
        .catch(() => false)
        .then((found) => setNewest({ id: focusMessageId, found }));
    } else if (newest?.id !== focusMessageId || newest.found) {
      return;
    } else if (refreshing || fetchingNext || nextPageFailed) {
      return;
    } else if (hasNextPage && olderReads.current < MAX_FOCUS_PAGES) {
      olderReads.current += 1;
      void onNextPage();
    } else {
      reached.current = focusMessageId;
      setMissing(focusMessageId);
      toBottom();
    }
  }, [rows, focusMessageId, hasNextPage, fetchingNext, nextPageFailed, refreshing, newest]);

  // The reader scrolling by hand ends the search: nothing pulls them back afterwards.
  const stopSeeking = () => {
    if (focusMessageId && asked.current === focusMessageId) reached.current = focusMessageId;
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM;
    if (atBottom.current) setShowNew(false);
    // While a linked message is being looked up, only that search reads pages. And until its
    // newest-page read is in, no older page at all, even once the reader has taken over: that read
    // would cancel it and keep the old cache.
    const seeking = !!focusMessageId && reached.current !== focusMessageId;
    const reading =
      !!focusMessageId &&
      asked.current === focusMessageId &&
      (newest?.id !== focusMessageId || refreshing);
    const older =
      !seeking && !reading && opened.current && hasNextPage && !fetchingNext && !nextPageFailed;
    // `asking` covers the gap before `fetchingNext` turns true: a second scroll event there would
    // cancel the read in flight and start it again.
    if (older && !asking.current && el.scrollTop <= NEAR_TOP) {
      asking.current = true;
      void Promise.resolve(onNextPage()).finally(() => {
        asking.current = false;
      });
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {fetchingNext ? (
        <p
          role="status"
          className="absolute inset-x-0 top-0 z-10 bg-surface/90 py-1 text-center text-xs text-ink-muted"
        >
          <LoaderCircle
            aria-hidden="true"
            className="mr-1 inline-block size-4 animate-spin motion-reduce:animate-none"
          />
          {t('loadingOlder')}
        </p>
      ) : nextPageFailed ? (
        <div className="flex items-center justify-center gap-2 border-b border-line py-1">
          <p role="alert" className="text-xs font-medium">
            {t('loadOlderError')}
          </p>
          <Button variant="outline" size="sm" onClick={() => void onNextPage()}>
            {t('retry')}
          </Button>
        </div>
      ) : null}
      {focusMessageId &&
      missing === focusMessageId &&
      !rows.some((row) => row.kind === 'message' && row.message.id === focusMessageId) ? (
        <p role="status" className="border-b border-line py-1 text-center text-xs text-ink-muted">
          {t('focusMissing')}
        </p>
      ) : null}
      <div
        ref={scrollRef}
        role="log"
        aria-live="polite"
        aria-label={t('log')}
        // Focusable so the history scrolls from the keyboard too.
        tabIndex={0}
        onScroll={onScroll}
        onWheel={stopSeeking}
        onTouchMove={stopSeeking}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand"
      >
        <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((v) => {
            const row = rows[v.index];
            if (!row) return null;
            return (
              <div
                key={v.key}
                data-index={v.index}
                ref={virtualizer.measureElement}
                className={`absolute inset-x-0 top-0${
                  row.kind === 'message' && row.message.id === focusMessageId ? ' bg-brand/10' : ''
                }`}
                aria-current={
                  row.kind === 'message' && row.message.id === focusMessageId ? 'true' : undefined
                }
                style={{ transform: `translateY(${v.start}px)` }}
              >
                {row.kind === 'history' ? (
                  <p className="py-3 text-center">
                    <span className="inline-block rounded-full border border-line bg-surface-raised px-3 py-1 text-xs text-ink-muted">
                      {t('history')}
                    </span>
                  </p>
                ) : row.kind === 'day' ? (
                  <p className="py-3 text-center">
                    <span className="inline-block rounded-full border border-line bg-surface-raised px-3 py-1 text-xs font-medium text-ink-muted">
                      {t('day', {
                        weekday: format.dateTime(row.date, { weekday: 'long' }),
                        date: `${format.dateTime(row.date, { day: '2-digit' })}/${format.dateTime(row.date, { month: '2-digit' })}`,
                      })}
                    </span>
                  </p>
                ) : row.kind === 'note' ? (
                  <NoteBubble note={row.note} onDelete={onDeleteNote} deleting={deletingNote} />
                ) : (
                  <MessageBubble
                    message={row.message}
                    group={group}
                    onReload={() => onReload(row.message)}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
      {showNew ? (
        <Button
          size="sm"
          onClick={toBottom}
          className="absolute bottom-3 left-1/2 -translate-x-1/2"
        >
          {t('newMessages')}
        </Button>
      ) : null}
    </div>
  );
}
