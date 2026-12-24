'use client';

import Link from 'next/link';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { PageHeading } from '@/components/ui/page-heading';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import { can, type Me } from '@/lib/auth/use-me';
import {
  expectedKeys,
  inventoryNotices,
  isEmptyDay,
  priorityRows,
  visibleCards,
  type VisibleCard,
} from '@/lib/dashboard/model';
import { formatVnd } from '@/lib/public-booking/model';
import { useDashboard, useDashboardRealtime } from '@/lib/dashboard/queries';
import { InventoryNotices } from './inventory-notices';
import { NextAppointmentsCard } from './next-appointments-card';
import { PriorityList } from './priority-list';

const GRID = 'grid grid-cols-3 gap-5 phone:grid-cols-1';
const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand';

function CardBody({ card }: Readonly<{ card: VisibleCard }>) {
  const t = useTranslations('dashboard');
  return (
    <>
      <p className="text-sm font-medium text-ink-muted">{t(`cards.${card.key}.label`)}</p>
      {card.money ? (
        <p className="text-3xl font-semibold break-words text-ink tabular-nums">
          {formatVnd(card.count)}
        </p>
      ) : (
        <p className="text-4xl font-semibold text-ink">
          {card.count}
          {card.capped ? '+' : ''}
        </p>
      )}
      {card.key === 'campaignBookings' && card.completed !== undefined ? (
        <p className="text-sm text-ink-muted">
          {t('cards.campaignBookings.completed', { count: card.completed })}
        </p>
      ) : null}
      {card.href ? (
        <p className="text-sm font-medium text-brand">{t(`cards.${card.key}.action`)}</p>
      ) : null}
    </>
  );
}

function StatCard({ card }: Readonly<{ card: VisibleCard }>) {
  const t = useTranslations('dashboard');
  const showOverdue = (card.overdue ?? 0) > 0 && card.slaMinutes != null;
  return (
    <Card className="gap-1 px-[22px] phone:px-[18px]" data-card={card.key}>
      {card.href ? (
        <Link href={card.href} className={`flex min-h-11 flex-col gap-1 rounded-control ${FOCUS}`}>
          <CardBody card={card} />
        </Link>
      ) : (
        <div className="flex min-h-11 flex-col gap-1">
          <CardBody card={card} />
        </div>
      )}
      {showOverdue ? (
        <Link
          href="/hop-chat?sla=overdue"
          className={`flex min-h-11 items-center text-sm font-medium text-danger ${FOCUS}`}
        >
          {t('overdue', { count: card.overdue ?? 0 })}
        </Link>
      ) : null}
    </Card>
  );
}

export function DashboardPage({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('dashboard');
  const shell = useTranslations('shell');
  const format = useFormatter();
  const dashboard = useDashboard(JSON.stringify(me.permissions));
  useDashboardRealtime();
  const data = dashboard.data;
  const cards = data ? visibleCards(data, data.date, me) : [];
  const notices = data && !dashboard.isError ? inventoryNotices(data, me) : [];
  const priority = data && !dashboard.isError ? priorityRows(data, me) : [];
  const canSeeAppointments = can(me, 'appointment.view');
  const dateLine = data
    ? format.dateTime(new Date(`${data.date}T12:00:00Z`), {
        dateStyle: 'full',
        timeZone: 'UTC',
      })
    : undefined;

  return (
    <div className="space-y-6">
      <PageHeading
        title={t('title')}
        description={dateLine ? `${t('subtitle')} · ${dateLine}` : t('subtitle')}
      />
      {dashboard.isPending ? (
        <SkeletonGroup role="status">
          <span className="sr-only">{shell('loading')}</span>
          <div aria-hidden="true" className={GRID}>
            {expectedKeys(me).map((key) => (
              <Skeleton key={key} className="h-[120px]" />
            ))}
          </div>
        </SkeletonGroup>
      ) : null}
      {dashboard.isError ? (
        <Notice tone="danger" live>
          <p className="font-medium">{t('loadError')}</p>
          <Button variant="outline" className="mt-2" onClick={() => void dashboard.refetch()}>
            {t('retry')}
          </Button>
        </Notice>
      ) : null}
      <InventoryNotices notices={notices} />
      {data && cards.length === 0 && notices.length === 0 ? (
        <EmptyState title={t('title')} description={t('emptyScope')} />
      ) : null}
      {cards.length > 0 ? (
        <>
          <div className={GRID}>
            {cards.map((card) => (
              <StatCard key={card.key} card={card} />
            ))}
          </div>
          {isEmptyDay(cards) && notices.length === 0 ? (
            <p className="text-sm text-ink-muted">{t('allDone')}</p>
          ) : null}
        </>
      ) : null}
      {priority.length > 0 || canSeeAppointments ? (
        <div className="grid grid-cols-2 gap-5 phone:grid-cols-1">
          <PriorityList rows={priority} />
          {canSeeAppointments ? <NextAppointmentsCard /> : null}
        </div>
      ) : null}
    </div>
  );
}
