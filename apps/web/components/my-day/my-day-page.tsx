'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { AppointmentSheet } from '@/components/appointments/appointment-sheet';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/client';
import { can, useMe } from '@/lib/auth/use-me';
import {
  emptyState,
  focusTarget,
  splitShifts,
  useAckAppointment,
  useMyToday,
} from '@/lib/my-day/model';
import { AppointmentCard, formatClock } from './appointment-card';
import { MyScheduleSection } from './my-schedule-section';

const dateLabel = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  weekday: 'long',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

export function MyDayPage() {
  const t = useTranslations('myDay');
  const router = useRouter();
  const params = useSearchParams();
  const me = useMe();
  const canAppointments = me.data !== undefined && can(me.data, 'appointment.view');
  const query = useMyToday(canAppointments);
  const scheduleUserId = me.data?.user.id;
  const ack = useAckAppointment();
  const [open, setOpen] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const handled = useRef<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const param = params.get('appointment');
  const data = query.data;
  const fresh = query.isFetchedAfterMount || !query.isFetching;
  const target = focus;

  useEffect(() => {
    if (!param) {
      handled.current = null;
      return;
    }
    if (!data || handled.current === param) return;
    const found = focusTarget(param, data.appointments);
    if (found === 'missing' && !fresh) return;
    handled.current = param;
    setFocus(found);
    if (found && found !== 'missing') {
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      document
        .getElementById(`appointment-${found}`)
        ?.scrollIntoView?.({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
    }
    const next = new URLSearchParams(params.toString());
    next.delete('appointment');
    const rest = next.toString();
    router.replace(rest ? `/lich-cua-toi?${rest}` : '/lich-cua-toi');
  }, [data, fresh, param, params, router]);

  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'shift.view')) return <ForbiddenPage />;
  if (canAppointments && query.error instanceof ApiError && query.error.status === 403)
    return <ForbiddenPage />;

  const onAck = (id: string) => {
    setMessage(null);
    ack.mutate(id, {
      onError: (error) => {
        const status = error instanceof ApiError ? error.status : 0;
        setMessage(
          status === 404 ? t('ackGone') : status === 409 ? t('ackChanged') : t('ackError'),
        );
        if (status === 404 || status === 409) void query.refetch();
      },
    });
  };

  let body;
  if (query.isError) {
    body = (
      <div className="flex flex-col items-start gap-2">
        <Notice tone="danger" live>
          {t('loadError')}
        </Notice>
        <Button className="min-h-11" variant="outline" onClick={() => void query.refetch()}>
          {t('retry')}
        </Button>
      </div>
    );
  } else if (!data) {
    body = (
      <div className="flex flex-col gap-3" aria-busy="true">
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
      </div>
    );
  } else {
    const shifts = splitShifts(data.shifts, data.date);
    const range = (list: typeof data.shifts) =>
      list
        .map((shift) => `${formatClock(shift.startsAt)}–${formatClock(shift.endsAt)}`)
        .join(' · ');
    const empty = emptyState({
      offToday: data.offToday,
      hasAppointments: data.appointments.length > 0,
    });
    body = (
      <>
        {empty.shift !== null || shifts.today.length > 0 ? (
          <p className="text-sm">
            {empty.shift === 'timeOff'
              ? t('timeOff')
              : empty.shift === 'noShift'
                ? t('noShift')
                : t('shiftToday', { range: range(shifts.today) })}
          </p>
        ) : null}
        {target === 'missing' ? <Notice live>{t('notVisible')}</Notice> : null}
        {empty.appointments ? <p className="text-sm">{t('noAppointments')}</p> : null}
        <ul className="flex flex-col gap-3">
          {data.appointments.map((item) => (
            <AppointmentCard
              key={item.id}
              appointment={item}
              scheduleUserId={scheduleUserId}
              focused={target === item.id}
              detailOpen={open === item.id}
              acking={ack.isPending && ack.variables === item.id}
              onAck={() => onAck(item.id)}
              onOpen={() => setOpen(item.id)}
            />
          ))}
        </ul>
        {shifts.tomorrow.length > 0 ? (
          <p className="text-sm">{t('shiftTomorrow', { range: range(shifts.tomorrow) })}</p>
        ) : null}
      </>
    );
  }

  return (
    <main className="mx-auto flex w-full max-w-xl flex-col gap-4 p-4">
      <h1 className="text-xl font-semibold">{t('title')}</h1>
      {canAppointments && data ? (
        <p className="text-sm text-muted-foreground">
          {dateLabel.format(new Date(`${data.date}T00:00:00+07:00`))}
        </p>
      ) : null}
      {message ? (
        <Notice tone="warning" live>
          {message}
        </Notice>
      ) : null}
      {canAppointments ? body : null}
      {canAppointments && open ? (
        <AppointmentSheet id={open} onClose={() => setOpen(null)} />
      ) : null}
      <MyScheduleSection
        me={me.data}
        todayAppointments={canAppointments ? data?.appointments.length : undefined}
      />
    </main>
  );
}
