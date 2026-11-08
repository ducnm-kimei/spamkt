'use client';
// The inbox list column (S2-17b; US-INB-04; wireframe inbox.md notes 3–7, "Biến thể theo quyền").
// Tabs by permission (display only: the API scopes every list and counter, CLAUDE.md invariant 2),
// filters in the query string, a virtual list of fixed-height rows that reads the next page near
// the end (brainstorm D7). Names and previews are shown exactly as the API returns them (a phone
// as a name comes masked), as text.
import { INBOX_CONVERSATION_STATUSES, type ConversationListItem } from '@spamkt/shared';
import { useVirtualizer } from '@tanstack/react-virtual';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useId, useMemo, useRef, type ReactNode } from 'react';
import { useFormatter, useNow, useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { ConversationRow } from '@/components/inbox/conversation-row';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { tabClassName } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api/client';
import { can, useMe } from '@/lib/auth/use-me';
import {
  inboxQueryString,
  inboxTabsOf,
  parseInboxFilters,
  unreadLabel,
  type InboxTab,
} from '@/lib/inbox/model';
import { useChannelStatus, useConversationCounts, useConversationList } from '@/lib/inbox/queries';
import { cn } from '@/lib/utils';

export const CONVERSATION_ROW_HEIGHT = 92;
const OVERSCAN = 8;
/** Read the next page once the last rendered row is this close to the end of what is loaded. */
const PREFETCH_ROWS = 5;
const SKELETON_ROWS = 6;
const focusRing =
  'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand';
const selectClass = cn(
  'h-11 min-w-0 flex-1 rounded-control border border-line bg-surface-raised px-2 text-base text-ink',
  'pointer-fine:text-sm',
  focusRing,
);

export function ConversationList({ activeId }: Readonly<{ activeId: string | null }>) {
  const t = useTranslations('inbox');
  const me = useMe();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const tabs = useMemo(() => (me.data ? inboxTabsOf(me.data) : []), [me.data]);
  const filters = useMemo(
    () => parseInboxFilters(new URLSearchParams(search), tabs),
    [search, tabs],
  );
  const tab = tabs.find((x) => x.key === filters.tab);
  const query = inboxQueryString(filters);
  const list = useConversationList(filters, tab?.queue);
  const counts = useConversationCounts(tabs.some((x) => x.key === 'unassigned'));
  const channels = useChannelStatus();
  const rows = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const tabsId = useId();

  const setParam = (key: 'status' | 'account', value: string) => {
    const params = new URLSearchParams(search);
    if (value) params.set(key, value);
    else params.delete(key);
    router.replace(`${pathname}?${inboxQueryString(parseInboxFilters(params, tabs))}`, {
      scroll: false,
    });
  };
  const tabLabel = (x: InboxTab) => {
    if (x.key !== 'unassigned') return t(`tabs.${x.key}`);
    const count = counts.data ? unreadLabel(counts.data.unassigned) : null;
    return count === null ? t('tabs.unassigned') : t('tabs.unassignedCount', { count });
  };

  if (!me.data) return null;
  if (list.error instanceof ApiError && list.error.status === 403) return <ForbiddenPage />;
  const accounts = channels.data ?? [];
  const owner = can(me.data, 'channel.connect');

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-2 px-3 pt-4 pb-2">
        <div
          role="tablist"
          aria-label={t('tabs.label')}
          className="flex overflow-x-auto border-b border-line"
        >
          {tabs.map((x) => (
            <Link
              key={x.key}
              id={`${tabsId}-${x.key}`}
              role="tab"
              aria-selected={x.key === filters.tab}
              aria-controls={`${tabsId}-panel`}
              href={`${pathname}?${inboxQueryString({ ...filters, tab: x.key })}`}
              replace
              scroll={false}
              className={tabClassName(x.key === filters.tab)}
            >
              {tabLabel(x)}
            </Link>
          ))}
        </div>
        <div className="flex gap-2">
          <select
            aria-label={t('filter.status')}
            value={filters.status ?? ''}
            onChange={(event) => setParam('status', event.target.value)}
            className={selectClass}
          >
            <option value="">{t('filter.allStatuses')}</option>
            {INBOX_CONVERSATION_STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`status.${s}`)}
              </option>
            ))}
          </select>
          {accounts.length >= 2 ? (
            <select
              aria-label={t('filter.account')}
              value={filters.account ?? ''}
              onChange={(event) => setParam('account', event.target.value)}
              className={selectClass}
            >
              <option value="">{t('filter.allAccounts')}</option>
              {accounts.map((a) => (
                <option key={a.channelAccountId} value={a.channelAccountId}>
                  {a.branchName}
                </option>
              ))}
            </select>
          ) : null}
        </div>
      </div>
      <div
        id={`${tabsId}-panel`}
        role="tabpanel"
        aria-labelledby={`${tabsId}-${filters.tab}`}
        className="flex min-h-0 flex-1 flex-col"
      >
        {list.isPending ? (
          <ul aria-busy="true" aria-label={t('loading')} className="flex flex-col">
            {Array.from({ length: SKELETON_ROWS }, (_, i) => (
              <li
                key={i}
                className="flex items-center gap-3 border-b border-line px-3"
                style={{ height: CONVERSATION_ROW_HEIGHT }}
              >
                <Skeleton className="size-[42px] shrink-0 rounded-full" />
                <div className="flex flex-1 flex-col gap-2">
                  <Skeleton className="h-3 w-2/3" />
                  <Skeleton className="h-3 w-1/2" />
                </div>
              </li>
            ))}
          </ul>
        ) : list.isError && !list.data ? (
          <Notice tone="danger" live>
            <p className="mb-2 font-medium">{t('loadError')}</p>
            <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
              {t('retry')}
            </Button>
          </Notice>
        ) : (
          <Rows
            rows={rows}
            query={query}
            activeId={activeId}
            hasNextPage={list.hasNextPage}
            fetching={list.isFetching}
            fetchingNext={list.isFetchingNextPage}
            nextPageFailed={list.isFetchNextPageError}
            onNextPage={list.fetchNextPage}
            empty={
              <EmptyState
                as="h2"
                title={t('emptyTitle')}
                description={filters.tab === 'unassigned' ? t('emptyQueue') : t('empty')}
                actions={
                  owner && channels.data?.length === 0 ? (
                    <Button asChild size="sm">
                      <Link href="/cai-dat/kenh-zalo">{t('connect')}</Link>
                    </Button>
                  ) : undefined
                }
              />
            }
          />
        )}
      </div>
    </div>
  );
}

function Rows({
  rows,
  query,
  activeId,
  hasNextPage,
  fetching,
  fetchingNext,
  nextPageFailed,
  onNextPage,
  empty,
}: Readonly<{
  rows: ConversationListItem[];
  query: string;
  activeId: string | null;
  hasNextPage: boolean;
  fetching: boolean;
  fetchingNext: boolean;
  /** A failed next page waits for the retry button: never read again by itself. */
  nextPageFailed: boolean;
  onNextPage: () => unknown;
  empty: ReactNode;
}>) {
  const t = useTranslations('inbox');
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => CONVERSATION_ROW_HEIGHT,
    overscan: OVERSCAN,
  });
  const visible = virtualizer.getVirtualItems();
  const lastIndex = visible.at(-1)?.index ?? -1;

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [query]);
  useEffect(() => {
    if (rows.length === 0 || !hasNextPage || fetching || nextPageFailed) return;
    if (lastIndex >= rows.length - PREFETCH_ROWS) void onNextPage();
  }, [lastIndex, rows.length, hasNextPage, fetching, nextPageFailed, onNextPage]);

  if (rows.length === 0) return empty;
  const day = (date: Date) => format.dateTime(date, { dateStyle: 'short' });
  const today = day(now);
  const when = (iso: string) => {
    const date = new Date(iso);
    return day(date) === today
      ? format.dateTime(date, { timeStyle: 'short' })
      : format.dateTime(date, { day: '2-digit', month: '2-digit' });
  };

  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
      <ul
        aria-label={t('list')}
        className="relative"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {visible.map((v) => {
          const row = rows[v.index];
          if (!row) return null;
          const active = row.id === activeId;
          return (
            <li
              key={row.id}
              className="absolute inset-x-0 top-0"
              style={{ height: v.size, transform: `translateY(${v.start}px)` }}
            >
              <ConversationRow row={row} query={query} active={active} when={when} />
            </li>
          );
        })}
      </ul>
      {fetchingNext ? (
        <p role="status" className="px-3 py-2 text-sm text-ink-muted">
          {t('loadingMore')}
        </p>
      ) : nextPageFailed ? (
        <div className="flex items-center gap-2 px-3 py-2">
          <p role="alert" className="text-sm font-medium">
            {t('loadMoreError')}
          </p>
          <Button variant="outline" size="sm" onClick={() => void onNextPage()}>
            {t('retry')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
