'use client';
// S3-17d; US-INB-12; brainstorm §3.8; invariants 2, 7: my notifications. The API lists them and
// says whether the conversation is still mine to open; the name shown is the one it returns, and
// no message or note text exists here.
import Link from 'next/link';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import {
  notificationHref,
  useMarkNotificationsRead,
  useNotifications,
  type NotificationRow,
} from '@/lib/notifications/queries';
import { cn } from '@/lib/utils';

const rowClass =
  'flex min-h-11 w-full items-start gap-3 rounded-control px-3 py-2 text-left text-sm';

export function NotificationList({ onNavigate }: Readonly<{ onNavigate?: () => void }>) {
  const t = useTranslations('shell.notifications');
  const format = useFormatter();
  const query = useNotifications();
  const markRead = useMarkNotificationsRead();
  const { refetch: reload } = query;
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];
  const unreadCount = query.data?.pages[0]?.unreadCount ?? 0;

  const when = (iso: string) => {
    const date = new Date(iso);
    const day = (d: Date) => format.dateTime(d, { dateStyle: 'short' });
    return day(date) === day(new Date())
      ? format.dateTime(date, { hour: '2-digit', minute: '2-digit' })
      : day(date);
  };

  const open = (row: NotificationRow) => {
    if (row.readAt === null) markRead.mutate({ ids: [row.id] });
    onNavigate?.();
  };

  return (
    <section aria-label={t('title')} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2 px-3">
        <h2 className="text-base font-semibold text-ink">{t('title')}</h2>
        {unreadCount > 0 ? (
          <Button variant="ghost" size="sm" onClick={() => markRead.mutate({ all: true })}>
            {t('readAll')}
          </Button>
        ) : null}
      </div>
      {query.isPending ? (
        <SkeletonGroup className="flex flex-col gap-2 px-3">
          <Skeleton className="h-11" />
          <Skeleton className="h-11" />
        </SkeletonGroup>
      ) : query.isError ? (
        <div className="flex flex-col items-start gap-2 px-3">
          <Notice tone="danger" live>
            {t('loadError')}
          </Notice>
          <Button variant="outline" size="sm" onClick={() => void reload()}>
            {t('retry')}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <p className="px-3 py-6 text-center text-sm text-ink-muted">{t('empty')}</p>
      ) : (
        <ul className="flex flex-col">
          {items.map((row) => {
            const href = notificationHref(row);
            const body = (
              <>
                <span
                  aria-hidden="true"
                  className={cn(
                    'mt-1.5 size-2 shrink-0 rounded-full',
                    row.readAt === null ? 'bg-brand' : 'bg-transparent',
                  )}
                />
                <span className="min-w-0 flex-1">
                  <span
                    className={cn(
                      'block',
                      row.readAt === null ? 'font-semibold' : 'text-ink-muted',
                    )}
                  >
                    {t(`kind.${row.kind}`)}
                  </span>
                  {row.conversation?.name ? (
                    <span className="block truncate text-ink">{row.conversation.name}</span>
                  ) : null}
                  {href === null ? (
                    <span className="block text-xs text-ink-muted">{t('gone')}</span>
                  ) : null}
                </span>
                <time dateTime={row.createdAt} className="shrink-0 text-xs text-ink-muted">
                  {when(row.createdAt)}
                </time>
              </>
            );
            return (
              <li key={row.id}>
                {href === null ? (
                  <div className={rowClass}>{body}</div>
                ) : (
                  <Link
                    href={href}
                    onClick={() => open(row)}
                    className={cn(
                      rowClass,
                      'hover:bg-surface focus-visible:outline-2 focus-visible:outline-brand',
                    )}
                  >
                    {body}
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {query.hasNextPage ? (
        <Button
          variant="ghost"
          size="sm"
          aria-disabled={query.isFetchingNextPage || undefined}
          onClick={() => void query.fetchNextPage()}
        >
          {t('loadMore')}
        </Button>
      ) : null}
    </section>
  );
}
