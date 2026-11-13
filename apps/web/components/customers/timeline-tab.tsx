'use client';
// S3-18f; US-CUS-07; brainstorm §3.8; invariants 2, 7: the "Lịch sử" tab. The server filters each
// item kind by permission; the filter only narrows what it returns. Mounted only while open.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { TimelineEntry } from '@/components/customers/timeline-item';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { can, useMe } from '@/lib/auth/use-me';
import {
  groupByDay,
  TIMELINE_GROUPS,
  useCustomerTimeline,
  type TimelineGroup,
} from '@/lib/customers/timeline';

const SELECT_CLASS =
  'h-11 rounded-control border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

export function TimelineTab({ customerId }: Readonly<{ customerId: string }>) {
  const t = useTranslations('customers.timeline');
  const me = useMe();
  const [group, setGroup] = useState<TimelineGroup>('all');
  const query = useCustomerTimeline(customerId, group);
  const canOpenChat = me.data !== undefined && can(me.data, 'chat.view');
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];
  const days = groupByDay(items, new Date());
  const filterId = `timeline-filter-${customerId}`;
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={filterId} className="text-sm text-ink-muted">
            {t('filter')}
          </label>
          <select
            id={filterId}
            value={group}
            onChange={(e) => setGroup(e.target.value as TimelineGroup)}
            className={SELECT_CLASS}
          >
            {(Object.keys(TIMELINE_GROUPS) as TimelineGroup[]).map((key) => (
              <option key={key} value={key}>
                {t(`groups.${key}`)}
              </option>
            ))}
          </select>
        </div>
        {query.isError ? (
          <Notice tone="danger" live>
            <p className="font-medium">{t('loadError')}</p>
            <Button variant="outline" className="mt-2" onClick={() => void query.refetch()}>
              {t('retry')}
            </Button>
          </Notice>
        ) : query.isPending ? (
          <div role="status" className="flex flex-col gap-2">
            <span className="sr-only">{t('loading')}</span>
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
          </div>
        ) : days.length === 0 ? (
          <EmptyState title={t('empty')} description="" as="h2" />
        ) : (
          <>
            {days.map((day) => (
              <section key={day.label} className="flex flex-col">
                <h3 className="text-xs font-semibold text-ink-muted">
                  {day.label === 'today' || day.label === 'yesterday' ? t(day.label) : day.label}
                </h3>
                <ul className="divide-y divide-line">
                  {day.items.map((item) => (
                    <TimelineEntry
                      key={`${item.kind}-${item.id}`}
                      item={item}
                      canOpenChat={canOpenChat}
                    />
                  ))}
                </ul>
              </section>
            ))}
            {query.hasNextPage ? (
              <Button
                variant="outline"
                disabled={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              >
                {t('more')}
              </Button>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
