'use client';
// Zalo session health of the whole platform (US-ADM-07; wireframe admin-channel-health.md notes
// 1-6). Only ids, states, counters and instants from platform_channel_health and the tenant
// directory: no branch, Zalo name or id, phone, session, message or customer. Read only: Super
// Admin never connects, rescans or removes an account. Filters go to the server; pages use a
// cursor; no realtime, [Làm mới] reads again. A state is never told by colour alone (glyph + text).
import {
  PLATFORM_CHANNEL_HEALTH_FILTERS as FILTERS,
  SESSION_STATES,
  type PlatformChannelHealthFilter as Filter,
  type SessionState,
} from '@spamkt/shared';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { sessionStateKey, stateGlyph } from '@/lib/channel/labels';
import { cn } from '@/lib/utils';

type Row = components['schemas']['PlatformChannelHealthTenantDto'];
const SELECT =
  'h-10 rounded-md border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

/** An instant in Asia/Ho_Chi_Minh: the time alone on the day of `asOf`, else date and time. */
export function useWhen(asOf: string | undefined) {
  const format = useFormatter();
  const none = useTranslations('channel')('none');
  const ref = asOf === undefined ? null : new Date(asOf);
  const day = (date: Date) => format.dateTime(date, { dateStyle: 'short' });
  return (iso: string | null) => {
    const date = iso === null ? null : new Date(iso);
    if (date === null || Number.isNaN(date.getTime())) return none;
    const today = ref !== null && !Number.isNaN(ref.getTime()) && day(date) === day(ref);
    return format.dateTime(
      date,
      today ? { timeStyle: 'short' } : { dateStyle: 'short', timeStyle: 'short' },
    );
  };
}

export function ChannelHealthOverview() {
  const t = useTranslations('platform.channelHealth');
  const c = useTranslations('channel');
  const p = useTranslations('platform.tenants');
  const format = useFormatter();
  const session = useAuthSession();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('unhealthy');
  const q = useDebounced(search.trim(), 300);

  const list = useInfiniteQuery({
    queryKey: ['platform', 'channel-health', { q, filter }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/platform/channel-health', {
          params: { query: { cursor: pageParam, filter, ...(q ? { q } : {}) } },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    // The tiles stay while another filter or search loads.
    placeholderData: keepPreviousData,
  });
  const first = list.data?.pages[0];
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  const when = useWhen(first?.asOf);
  const label = (f: Filter) =>
    f === 'unhealthy' || f === 'all'
      ? t(`filters.${f}`)
      : f === 'unconfirmed'
        ? c('state.unconfirmed')
        : c(sessionStateKey(f));
  const glyph = (f: SessionState | 'unconfirmed') =>
    f === 'unconfirmed' ? stateGlyph('connected', true) : stateGlyph(f);

  const box = 'flex h-full w-full flex-col items-start gap-1 rounded-lg border p-3 text-left';
  const figure = (value: number) => (
    <span className="text-2xl font-semibold tabular-nums">{format.number(value)}</span>
  );
  // A state or "Chưa xác nhận" tile filters the list; "Rớt 24h" is a figure only.
  const tile = (key: SessionState | 'unconfirmed', value: number) => (
    <li key={key}>
      <button
        type="button"
        aria-pressed={filter === key}
        onClick={() => setFilter(filter === key ? 'unhealthy' : key)}
        className={cn(
          box,
          'hover:bg-line/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand',
          filter === key ? 'border-brand bg-line/50' : 'border-line bg-surface-raised',
        )}
      >
        <span className="text-sm text-ink-muted">
          <span aria-hidden="true">{glyph(key)} </span>
          {label(key)}
        </span>
        {figure(value)}
      </button>
    </li>
  );
  const counts = (row: Row) => (
    <ul className="flex flex-col gap-0.5">
      {SESSION_STATES.map((s) => ({
        s,
        // Unconfirmed accounts are `connected` too; show them once, on the unconfirmed line.
        n: s === 'connected' ? row.byState[s] - row.unconfirmed : row.byState[s],
      }))
        .filter(({ n }) => n > 0)
        .map(({ s, n }) => (
          <li key={s} className="whitespace-nowrap">
            <span aria-hidden="true">{glyph(s)}</span> {c(sessionStateKey(s))} {format.number(n)}
          </li>
        ))}
      {row.unconfirmed > 0 ? (
        <li className="whitespace-nowrap">
          <span aria-hidden="true">{glyph('unconfirmed')}</span> {c('state.unconfirmed')}{' '}
          {format.number(row.unconfirmed)}
        </li>
      ) : null}
    </ul>
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">{t('title')}</h1>
        <div className="flex items-center gap-3">
          {first ? (
            <span className="text-sm text-ink-muted">
              {t('updated', {
                time: format.dateTime(new Date(first.asOf), { timeStyle: 'short' }),
              })}
            </span>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            aria-disabled={list.isFetching}
            onClick={() => void list.refetch()}
          >
            {t('refresh')}
          </Button>
        </div>
      </div>
      {first ? (
        <ul
          aria-label={t('overview')}
          className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8"
        >
          {SESSION_STATES.map((s) => tile(s, first.overview.byState[s]))}
          <li>
            <div className={cn(box, 'border-line bg-surface-raised')}>
              <span className="text-sm text-ink-muted">{c('board.drops')}</span>
              {figure(first.overview.drops24h)}
            </div>
          </li>
          {tile('unconfirmed', first.overview.unconfirmed)}
        </ul>
      ) : null}
      <form
        role="search"
        aria-label={t('filters.label')}
        className="flex flex-wrap gap-2"
        onSubmit={(e) => e.preventDefault()}
      >
        <Input
          type="search"
          aria-label={t('filters.search')}
          placeholder={t('filters.search')}
          value={search}
          maxLength={100}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full sm:w-64"
        />
        <select
          aria-label={t('filters.filter')}
          value={filter}
          onChange={(e) => setFilter(e.target.value as Filter)}
          className={SELECT}
        >
          {FILTERS.map((f) => (
            <option key={f} value={f}>
              {label(f)}
            </option>
          ))}
        </select>
      </form>
      {list.isPending ? (
        <p role="status" className="text-ink-muted">
          {c('loading')}
        </p>
      ) : null}
      {list.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="font-medium">
            {c('loadError')}
          </p>
          <Button variant="outline" onClick={() => void list.refetch()}>
            {c('retry')}
          </Button>
        </div>
      ) : null}
      {first && items.length === 0 ? (
        <p className="text-ink-muted">
          {first.overview.total === 0 ? t('list.empty') : t('list.noMatch')}
        </p>
      ) : null}
      {items.length > 0 ? (
        <Table aria-label={t('list.aria')}>
          <TableHeader>
            <TableRow>
              <TableHead>{t('columns.tenant')}</TableHead>
              <TableHead>{t('columns.accounts')}</TableHead>
              <TableHead>{t('columns.byState')}</TableHead>
              <TableHead>{c('board.drops')}</TableHead>
              <TableHead>{t('columns.lastEvent')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((row) => (
              <TableRow key={row.tenantId}>
                <TableCell>
                  <div className="flex flex-col">
                    <span>
                      <Link
                        href={`/quan-tri/kenh-zalo/${row.tenantId}`}
                        className="font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
                      >
                        {row.name}
                      </Link>
                      {row.status === 'suspended' ? (
                        <span className="ml-2 text-sm whitespace-nowrap">
                          <span aria-hidden="true">⊘</span> {p('status.suspended')}
                        </span>
                      ) : null}
                    </span>
                    <span className="text-sm text-ink-muted">{row.slug}</span>
                  </div>
                </TableCell>
                <TableCell className="tabular-nums">{format.number(row.accounts)}</TableCell>
                <TableCell>{counts(row)}</TableCell>
                <TableCell className="tabular-nums">{format.number(row.drops24h)}</TableCell>
                <TableCell className="whitespace-nowrap">
                  {t('range', {
                    newest: when(row.lastEventNewest),
                    oldest: when(row.lastEventOldest),
                  })}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
      {list.hasNextPage ? (
        <Button
          variant="outline"
          className="self-start"
          aria-disabled={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        >
          {p('list.loadMore')}
        </Button>
      ) : null}
    </div>
  );
}
