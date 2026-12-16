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
import { dayLongLabel } from '@/components/shifts/day-picker';
import {
  buildScheduleRows,
  groupEmptyRuns,
  formatRunRange,
  scheduleWindow,
  useMySchedule,
  windowWeeks,
  type ScheduleRow,
} from '@/lib/my-day/schedule';
import { ScheduleWeekStrip } from './schedule-week-strip';
import { requestBranches } from '@/lib/shift/requests';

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

export function MyScheduleSection({
  me,
  todayAppointments = 0,
}: Readonly<{ me: Me; todayAppointments?: number }>) {
  const t = useTranslations('myDay');
  const client = useQueryClient();
  const [today] = useState(() => utcMsToLocal(Date.now()).date);
  const [selected, setSelected] = useState(today);
  const range = useMemo(() => scheduleWindow(today), [today]);
  const weeks = useMemo(() => windowWeeks(range.from), [range.from]);
  const appointmentDates = useMemo(
    () => new Map<string, number>(todayAppointments > 0 ? [[today, todayAppointments]] : []),
    [today, todayAppointments],
  );
  const query = useMySchedule(range);
  const [dialog, setDialog] = useState(false);
  const data = query.data;
  const rows = useMemo(
    () =>
      data ? buildScheduleRows({ from: range.from, days: data.days, timeOff: data.timeOff }) : [],
    [data, range.from],
  );
  const rowMap = useMemo(() => {
    const map = new Map<string, ScheduleRow>();
    for (const row of rows) map.set(row.date, row);
    return map;
  }, [rows]);
  const runs = useMemo(
    () => groupEmptyRuns(rows, new Set(appointmentDates.keys())),
    [rows, appointmentDates],
  );
  const allEmpty =
    rows.length > 0 &&
    rows.every((row) => row.ranges.length === 0 && row.leave === null) &&
    appointmentDates.size === 0;
  const selectedRow = rowMap.get(selected);
  const allBranches = requestBranches(me);
  const worked = new Set((data?.days ?? []).map((day) => day.branchId));
  const candidates = allBranches.filter((item) => worked.has(item.id));
  const branch =
    candidates.length === 1 ? candidates[0] : allBranches.length === 1 ? allBranches[0] : undefined;
  const needsPicker = !branch && allBranches.length > 1;
  const canRegister = can(me, 'shift.register');
  const canSeeAll = canRegister || can(me, 'shift.manage');

  const actions =
    canRegister && (branch || needsPicker) ? (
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
      </div>
    ) : null;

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
        <div className="grid grid-cols-7 gap-0.5">
          {Array.from({ length: 7 }, (_, i) => (
            <Skeleton key={i} className="h-14" />
          ))}
        </div>
        <Skeleton className="h-24" />
      </div>
    );
  } else {
    body = (
      <>
        <ScheduleWeekStrip
          weeks={weeks}
          rows={rowMap}
          selected={selected}
          today={today}
          appointmentDates={appointmentDates}
          onSelect={setSelected}
        />
        <div
          role="region"
          aria-labelledby="my-schedule-detail"
          className="flex flex-col gap-2 rounded-control border border-line p-3"
        >
          <h3 id="my-schedule-detail" aria-live="polite" className="text-base font-semibold">
            {t('detailTitle', { day: dayLongLabel(selected) })}
          </h3>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {selectedRow?.leave === 'approved' && selectedRow.ranges.length === 0 ? (
              <span>{t('onLeaveDay')}</span>
            ) : null}
            {selectedRow && selectedRow.ranges.length > 0 ? (
              <ul className="flex flex-col gap-1">
                {selectedRow.ranges.map((range) => (
                  <li key={range}>{range}</li>
                ))}
              </ul>
            ) : selectedRow?.leave === 'approved' ? null : (
              <span className="text-muted-foreground">{t('noShiftSelected')}</span>
            )}
            {selectedRow?.leave === 'approved' ? (
              <Badge tone="success">{t('leaveApproved')}</Badge>
            ) : null}
            {selectedRow?.leave === 'pending' ? (
              <Badge tone="warning">{t('leavePending')}</Badge>
            ) : null}
          </div>
          {selected === today && todayAppointments > 0 ? (
            <p className="text-sm">{t('appointmentsToday', { count: todayAppointments })}</p>
          ) : null}
          {actions}
        </div>
        {allEmpty ? (
          <p className="text-sm text-muted-foreground">{t('allEmpty')}</p>
        ) : runs.length > 0 ? (
          <ul className="flex flex-col gap-1 text-sm text-muted-foreground">
            {runs.map((run) => (
              <li key={run.from}>{t('emptyRun', { range: formatRunRange(run.from, run.to) })}</li>
            ))}
          </ul>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-semibold">{t('requestsTitle')}</h3>
          {canSeeAll ? (
            <Link className="min-h-11 content-center text-sm underline" href="/lich-lam-viec/nghi">
              {t('allRequests')}
            </Link>
          ) : null}
        </div>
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
      {data ? null : actions}
      {data || !canSeeAll ? null : (
        <Link className="min-h-11 content-center text-sm underline" href="/lich-lam-viec/nghi">
          {t('allRequests')}
        </Link>
      )}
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
