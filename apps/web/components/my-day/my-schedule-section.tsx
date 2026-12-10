'use client';

import { useQueryClient } from '@tanstack/react-query';
import { utcMsToLocal } from '@spamkt/shared';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { TimeOffDialog } from '@/components/shifts/requests/request-dialogs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { can, type Me } from '@/lib/auth/use-me';
import { buildScheduleRows, scheduleWindow, useMySchedule } from '@/lib/my-day/schedule';
import { requestBranches } from '@/lib/shift/requests';

const dayLabel = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  weekday: 'long',
  day: '2-digit',
  month: '2-digit',
});
const dateOnly = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
});
const clock = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const STATUS_TONE = { pending: 'warning', approved: 'success', rejected: 'danger' } as const;

export function MyScheduleSection({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('myDay');
  const client = useQueryClient();
  const [today] = useState(() => utcMsToLocal(Date.now()).date);
  const range = useMemo(() => scheduleWindow(today), [today]);
  const query = useMySchedule(range);
  const [dialog, setDialog] = useState(false);
  const data = query.data;
  const rows = useMemo(
    () =>
      data ? buildScheduleRows({ from: range.from, days: data.days, timeOff: data.timeOff }) : [],
    [data, range.from],
  );
  const allBranches = requestBranches(me);
  const worked = new Set((data?.days ?? []).map((day) => day.branchId));
  const candidates = allBranches.filter((item) => worked.has(item.id));
  const branch =
    candidates.length === 1 ? candidates[0] : allBranches.length === 1 ? allBranches[0] : undefined;
  const needsPicker = !branch && allBranches.length > 1;
  const canRegister = can(me, 'shift.register');
  const canSeeAll = canRegister || can(me, 'shift.manage');

  let body;
  if (query.isError) {
    body = (
      <div className="flex flex-col items-start gap-2">
        <Notice tone="danger" live>
          {t('scheduleError')}
        </Notice>
        <Button className="min-h-11" variant="outline" onClick={() => void query.refetch()}>
          {t('retry')}
        </Button>
      </div>
    );
  } else if (!data) {
    body = (
      <div role="status" className="flex flex-col gap-2">
        <span className="sr-only">{t('loadingSchedule')}</span>
        <Skeleton className="h-11" />
        <Skeleton className="h-11" />
        <Skeleton className="h-11" />
      </div>
    );
  } else {
    body = (
      <>
        <ul className="flex flex-col divide-y divide-line">
          {rows.map((row) => (
            <li key={row.date} className="flex min-h-11 items-center justify-between gap-3 py-2">
              <span className="text-sm font-medium">
                {dayLabel.format(new Date(`${row.date}T12:00:00+07:00`))}
              </span>
              <span className="flex flex-wrap items-center justify-end gap-2 text-sm">
                {row.ranges.length > 0 ? (
                  row.ranges.join(' · ')
                ) : (
                  <span className="text-muted-foreground">{t('noShiftDay')}</span>
                )}
                {row.leave ? (
                  <Badge tone={row.leave === 'approved' ? 'success' : 'warning'}>
                    {row.leave === 'approved' ? t('leaveApproved') : t('leavePending')}
                  </Badge>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
        <h3 className="text-base font-semibold">{t('requestsTitle')}</h3>
        {data.timeOff.length === 0 ? (
          <p className="text-sm">{t('noRequests')}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line">
            {data.timeOff.map((item) => {
              const startDay = utcMsToLocal(Date.parse(item.startsAt)).date;
              const lastDay = utcMsToLocal(Date.parse(item.endsAt) - 1).date;
              const first = dateOnly.format(new Date(item.startsAt));
              const last = dateOnly.format(new Date(Date.parse(item.endsAt) - 1));
              return (
                <li key={item.id} className="flex min-h-11 items-center justify-between gap-3 py-2">
                  <span className="text-sm">
                    {startDay === lastDay ? first : `${first} – ${last}`}
                    {' · '}
                    {item.allDay
                      ? t('allDay')
                      : `${clock.format(new Date(item.startsAt))}–${clock.format(new Date(item.endsAt))}`}
                  </span>
                  <Badge tone={STATUS_TONE[item.status]}>{t(`status.${item.status}`)}</Badge>
                </li>
              );
            })}
          </ul>
        )}
      </>
    );
  }

  return (
    <section className="flex flex-col gap-3" aria-labelledby="my-schedule-title">
      <h2 id="my-schedule-title" className="text-lg font-semibold">
        {t('scheduleTitle')}
      </h2>
      <p className="text-sm text-muted-foreground">{t('scheduleHint')}</p>
      {body}
      <div className="flex flex-wrap items-center gap-3">
        {canRegister && branch ? (
          <Button className="min-h-11" onClick={() => setDialog(true)}>
            {t('requestLeave')}
          </Button>
        ) : null}
        {canRegister && needsPicker ? (
          <Link
            className="inline-flex min-h-11 items-center rounded-md border border-line px-4 text-sm font-medium"
            href="/lich-lam-viec/nghi"
          >
            {t('requestLeave')}
          </Link>
        ) : null}
        {canSeeAll ? (
          <Link className="min-h-11 content-center text-sm underline" href="/lich-lam-viec/nghi">
            {t('allRequests')}
          </Link>
        ) : null}
      </div>
      {dialog && branch ? (
        <TimeOffDialog
          userId={me.user.id}
          branchId={branch.id}
          today={today}
          onClose={() => {
            setDialog(false);
            void client.invalidateQueries({ queryKey: ['my-schedule'] });
          }}
        />
      ) : null}
    </section>
  );
}
