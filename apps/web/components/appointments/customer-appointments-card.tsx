'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/client';
import { OPEN_STATUSES, upcomingOf, useCustomerUpcoming } from '@/lib/appointments/customer';
import { can, useMe } from '@/lib/auth/use-me';
import { AppointmentForm } from './appointment-form';

const dateTime = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const linkClass =
  'min-h-11 text-sm text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand';
function formatTime(value: string) {
  const parts = dateTime.formatToParts(new Date(value));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value;
  return `${part('day')}/${part('month')} ${part('hour')}:${part('minute')}`;
}

export function CustomerAppointmentsCard({
  customerId,
  onCreate,
  viewAllHref,
}: Readonly<{
  customerId: string;
  onCreate?: () => void;
  viewAllHref?: string;
}>) {
  const t = useTranslations('appointments');
  const me = useMe();
  const allowed =
    me.data !== undefined && can(me.data, 'customer.view') && can(me.data, 'appointment.view');
  const query = useCustomerUpcoming(customerId, allowed);
  if (!allowed) return null;
  if (query.error instanceof ApiError && (query.error.status === 403 || query.error.status === 404))
    return null;
  const items = upcomingOf(query.data ?? [], Date.now());
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h3">{t('customerCard.title')}</CardTitle>
        {onCreate && me.data && can(me.data, 'appointment.create') ? (
          <Button variant="outline" onClick={onCreate}>
            {t('customerCard.create')}
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {query.isPending ? (
          <div aria-busy="true" className="grid gap-2">
            <Skeleton className="h-11" />
            <Skeleton className="h-11" />
          </div>
        ) : query.isError ? (
          <Notice tone="warning" live>
            {t('customerCard.loadError')}{' '}
            <Button variant="ghost" onClick={() => void query.refetch()}>
              {t('customerCard.retry')}
            </Button>
          </Notice>
        ) : items.length ? (
          <ul className="flex flex-col gap-2">
            {items.map((item) => {
              const status = OPEN_STATUSES.find((status) => status === item.status);
              return (
                <li key={item.id}>
                  <Link
                    href={`/lich-hen?id=${item.id}`}
                    className={`flex flex-col justify-center gap-1 break-words ${linkClass}`}
                  >
                    <span>
                      {formatTime(item.startsAt)} · {item.serviceName}
                    </span>
                    <span className="text-ink-muted">
                      {status ? t(`status.${status}`) : null}
                      {item.performerName ? ` · ${item.performerName}` : ''}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-sm text-ink-muted">{t('customerCard.empty')}</p>
        )}
        {viewAllHref ? (
          <Link href={viewAllHref} className={`inline-flex items-center font-medium ${linkClass}`}>
            {t('customerCard.viewAll')}
          </Link>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function CreateAppointmentButton({
  customer,
  branchId = '',
}: Readonly<{
  customer: { id: string; name: string | null };
  branchId?: string;
}>) {
  const t = useTranslations('appointments.customerCard');
  const me = useMe();
  const [open, setOpen] = useState(false);
  if (!me.data || !can(me.data, 'appointment.create') || !can(me.data, 'customer.view'))
    return null;
  const todayVn = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(
    new Date(),
  );
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        {t('create')}
      </Button>
      {open ? (
        <AppointmentForm
          me={me.data}
          date={todayVn}
          initialCustomer={customer}
          initialBranchId={branchId}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
