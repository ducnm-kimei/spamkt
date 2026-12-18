'use client';

import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { customerLabel } from '@/lib/appointments/customer-label';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/client';
import { dayRange, localDate, todayInVietnam, type Appointment } from '@/lib/appointments/model';
import { useAppointments, useAppointmentsRealtime } from '@/lib/appointments/queries';
import { NEXT_PHONE_MAX, nextAppointments } from '@/lib/dashboard/model';

const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand';
const TITLE_ID = 'dashboard-next-appointments-title';
const timeFormat = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour: '2-digit',
  minute: '2-digit',
});
const formatTime = (value: string) => timeFormat.format(new Date(value));

export function NextAppointmentsCard() {
  const t = useTranslations('dashboard');
  const ta = useTranslations('appointments');
  const shell = useTranslations('shell');
  const today = todayInVietnam();
  const list = useAppointments(dayRange(today));
  useAppointmentsRealtime();
  if (list.error instanceof ApiError && (list.error.status === 403 || list.error.status === 404)) {
    return null;
  }
  const items = nextAppointments((list.data?.items ?? []) as Appointment[]);
  return (
    <Card>
      <section aria-labelledby={TITLE_ID} className="flex flex-col gap-4">
        <CardHeader>
          <CardTitle id={TITLE_ID}>{t('next.title')}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {list.isPending ? (
            <SkeletonGroup role="status" className="flex flex-col gap-2">
              <span className="sr-only">{shell('loading')}</span>
              <Skeleton className="h-11" />
              <Skeleton className="h-11" />
              <Skeleton className="h-11" />
            </SkeletonGroup>
          ) : list.isError ? (
            <Notice tone="danger" live>
              <p className="font-medium">{t('next.loadError')}</p>
              <Button variant="outline" className="mt-2" onClick={() => void list.refetch()}>
                {t('retry')}
              </Button>
            </Notice>
          ) : items.length === 0 ? (
            <p className="text-sm text-ink-muted">{t('next.empty')}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {items.map((appointment, index) => (
                <li
                  key={appointment.id}
                  className={index >= NEXT_PHONE_MAX ? 'phone:hidden' : undefined}
                >
                  <Link
                    href={`/lich-hen?${new URLSearchParams({
                      tab: 'ngay',
                      date: localDate(appointment.startsAt),
                      id: appointment.id,
                    }).toString()}`}
                    className={`flex min-h-11 items-start justify-between gap-3 rounded-control border border-line bg-surface-raised p-3 text-ink hover:border-brand ${FOCUS}`}
                  >
                    <span className="flex min-w-0 flex-col gap-1">
                      <span className="font-semibold">{formatTime(appointment.startsAt)}</span>
                      <span className="font-medium">
                        {customerLabel(appointment.customer.name, ta('unnamedCustomer'))}
                      </span>
                      <span className="text-sm text-ink-muted">{appointment.serviceName}</span>
                      <span className="text-sm text-ink-muted">
                        {appointment.performerName ?? ta('unassigned')}
                      </span>
                    </span>
                    <Badge tone={appointment.status === 'confirmed' ? 'success' : 'brand'}>
                      {ta(`status.${appointment.status}`)}
                    </Badge>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
        <CardFooter>
          <Link
            href={`/lich-hen?tab=ngay&date=${today}`}
            className={`inline-flex min-h-11 items-center text-sm font-medium text-brand underline-offset-4 hover:underline ${FOCUS}`}
          >
            {t('next.viewAll')}
          </Link>
        </CardFooter>
      </section>
    </Card>
  );
}
