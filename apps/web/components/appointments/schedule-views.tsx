'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { customerLabel } from '@/lib/appointments/customer-label';
import { DayPicker, dayLongLabel } from '@/components/shifts/day-picker';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import {
  localDate,
  groupByPerformer,
  overlappingIds,
  todayInVietnam,
  weekCells,
  type Appointment,
} from '@/lib/appointments/model';
import { mondayOf, pickWeekDay, weekDates, type WeekPick } from '@/lib/shifts/grid';

const formatTime = (value: string) =>
  new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
const formatDay = (value: string) =>
  new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    weekday: 'short',
    day: '2-digit',
    month: '2-digit',
  }).format(new Date(`${value}T12:00:00+07:00`));

const detailHref = (id: string, detailQuery = '') =>
  `/lich-hen?${new URLSearchParams({
    ...Object.fromEntries(new URLSearchParams(detailQuery)),
    id,
  }).toString()}`;

function AppointmentCard({
  item,
  pending = false,
  overlap = false,
  detailQuery = '',
}: Readonly<{ item: Appointment; pending?: boolean; overlap?: boolean; detailQuery?: string }>) {
  const t = useTranslations('appointments');
  return (
    <Link
      href={detailHref(item.id, detailQuery)}
      className="block rounded-card border border-line bg-surface-raised p-3 text-ink hover:border-brand focus-visible:outline-2 focus-visible:outline-brand"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">
          {formatTime(item.startsAt)}–{formatTime(item.endsAt)}
        </span>
        <span className="flex flex-wrap items-center gap-1">
          {overlap ? <Badge tone="warning">{t('overlapBadge')}</Badge> : null}
          {item.source === 'walk_in' ? <Badge tone="neutral">{t('walkInBadge')}</Badge> : null}
          <Badge
            tone={
              item.status === 'pending'
                ? 'warning'
                : item.status === 'confirmed'
                  ? 'success'
                  : 'neutral'
            }
          >
            {t(`status.${item.status}`)}
          </Badge>
        </span>
      </div>
      <p className="mt-2 font-medium text-ink">
        {customerLabel(item.customer.name, t('unnamedCustomer'))}
      </p>
      <p className="text-sm text-ink-muted">
        {item.serviceName} · {item.performerName ?? t('unassigned')}
      </p>
      {pending ? (
        <div className="mt-3 flex flex-wrap gap-2 text-xs text-ink-muted">
          {new Date(item.startsAt).valueOf() < Date.now() ? (
            <Badge tone="danger">{t('overdue')}</Badge>
          ) : null}
          {item.customerNotNotified ? <Badge tone="warning">{t('notNotified')}</Badge> : null}
          <span>{formatDay(localDate(item.startsAt))}</span>
        </div>
      ) : null}
    </Link>
  );
}

export function DaySchedule({
  items,
  detailQuery,
}: Readonly<{ items: Appointment[]; detailQuery?: string }>) {
  const t = useTranslations('appointments');
  if (items.length === 0)
    return <EmptyState as="h2" title={t('empty.day')} description={t('empty.day')} />;
  const columns = groupByPerformer(items);
  const overlapping = overlappingIds(items);
  return (
    <>
      <div className="grid gap-3 lg:grid-cols-[repeat(auto-fit,minmax(220px,1fr))]">
        {columns.map((column) => (
          <section
            key={column.id ?? 'unassigned'}
            aria-label={
              column.id === null ? t('unassigned') : (column.items[0]?.performerName ?? t('staff'))
            }
            className="hidden min-w-0 lg:block"
          >
            <h2 className="mb-2 border-b border-line pb-2 text-sm font-semibold">
              {column.id === null
                ? t('unassigned')
                : (column.items[0]?.performerName ?? t('staff'))}
            </h2>
            <div className="flex flex-col gap-2">
              {column.items.map((item) => (
                <AppointmentCard
                  key={item.id}
                  item={item}
                  overlap={overlapping.has(item.id)}
                  detailQuery={detailQuery}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
      <div className="flex flex-col gap-2 lg:hidden">
        {items
          .toSorted((a, b) => a.startsAt.localeCompare(b.startsAt))
          .map((item) => (
            <AppointmentCard
              key={item.id}
              item={item}
              overlap={overlapping.has(item.id)}
              detailQuery={detailQuery}
            />
          ))}
      </div>
    </>
  );
}

export function WeekSchedule({
  items,
  date,
  detailQuery,
  onSelectDay,
}: Readonly<{
  items: Appointment[];
  date: string;
  detailQuery?: string;
  onSelectDay: (date: string) => void;
}>) {
  const t = useTranslations('appointments');
  const [pick, setPick] = useState<WeekPick | null>(null);
  const days = weekDates(mondayOf(date));
  const selectedDay = pickWeekDay(days, pick, date);
  const rows = groupByPerformer(items).toSorted((a, b) => {
    if (a.id === null) return b.id === null ? 0 : 1;
    if (b.id === null) return -1;
    return a.name.localeCompare(b.name, 'vi');
  });
  const dayCounts = weekCells(items);
  const dayItems = items
    .filter((i) => localDate(i.startsAt) === selectedDay)
    .toSorted((a, b) => a.startsAt.localeCompare(b.startsAt));
  return (
    <>
      <div className="hidden max-h-[70dvh] overflow-auto border-l border-t border-line lg:block">
        <table className="w-full table-fixed border-separate border-spacing-0 text-ink">
          <caption className="sr-only">{t('week.tableLabel')}</caption>
          <thead>
            <tr>
              <th
                scope="col"
                className="sticky left-0 top-0 z-30 w-36 border-b border-r border-line bg-surface px-1.5 py-1 text-left text-xs"
              >
                {t('week.person')}
              </th>
              {days.map((day) => (
                <th
                  key={day}
                  scope="col"
                  className="sticky top-0 z-20 border-b border-r border-line bg-surface px-1.5 py-1 text-left text-xs"
                >
                  <button
                    type="button"
                    onClick={() => onSelectDay(day)}
                    aria-label={t('week.openDay', { day: formatDay(day) })}
                    className="min-h-8 w-full text-left font-semibold underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-brand"
                  >
                    {formatDay(day)}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((column) => {
              const name =
                column.id === null
                  ? t('unassigned')
                  : (column.items[0]?.performerName ?? t('staff'));
              const cells = weekCells(column.items);
              return (
                <tr key={column.id ?? 'unassigned'}>
                  <th
                    scope="row"
                    title={name}
                    className="sticky left-0 z-10 truncate border-b border-r border-line bg-surface px-1.5 py-1 text-left text-xs"
                  >
                    {name}
                  </th>
                  {days.map((day) => {
                    const cell = cells.get(day);
                    return (
                      <td
                        key={day}
                        className="border-b border-r border-line px-1.5 py-1 align-top text-xs"
                      >
                        {cell ? (
                          <ul className="flex flex-col gap-1">
                            {cell.items.map((item) => (
                              <li key={item.id}>
                                <Link
                                  href={detailHref(item.id, detailQuery)}
                                  title={
                                    item.source === 'walk_in'
                                      ? `${t('walkInBadge')} · ${item.serviceName}`
                                      : item.serviceName
                                  }
                                  className="block truncate rounded-control px-1 py-0.5 hover:bg-brand-soft focus-visible:outline-2 focus-visible:outline-brand"
                                >
                                  {formatTime(item.startsAt)}{' '}
                                  {item.source === 'walk_in' ? `${t('walkInBadge')} · ` : null}
                                  {customerLabel(item.customer.name, t('unnamedCustomer'))}
                                </Link>
                              </li>
                            ))}
                            {cell.more > 0 ? (
                              <li>
                                <button
                                  type="button"
                                  onClick={() => onSelectDay(day)}
                                  aria-label={t('week.moreAria', {
                                    count: cell.count,
                                    day: formatDay(day),
                                  })}
                                  className="min-h-8 font-semibold text-brand focus-visible:outline-2 focus-visible:outline-brand"
                                >
                                  {t('week.more', { count: cell.more })}
                                </button>
                              </li>
                            ) : null}
                          </ul>
                        ) : null}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="flex flex-col gap-3 lg:hidden">
        <DayPicker
          days={days}
          counts={new Map(days.map((d) => [d, dayCounts.get(d)?.count ?? 0]))}
          value={selectedDay}
          today={todayInVietnam()}
          onChange={(day) => setPick({ anchor: date, day })}
        />
        <section aria-label={dayLongLabel(selectedDay)}>
          <h2 aria-live="polite" className="mb-2 text-sm font-semibold">
            {dayLongLabel(selectedDay)}
          </h2>
          {dayItems.length === 0 ? (
            <p className="text-sm text-ink-muted">{t('empty.day')}</p>
          ) : (
            <div className="flex flex-col gap-2">
              {dayItems.map((item) => (
                <AppointmentCard key={item.id} item={item} detailQuery={detailQuery} />
              ))}
            </div>
          )}
        </section>
      </div>
    </>
  );
}

export function PendingSchedule({
  items,
  detailQuery,
}: Readonly<{ items: Appointment[]; detailQuery?: string }>) {
  const t = useTranslations('appointments');
  if (items.length === 0)
    return <EmptyState as="h2" title={t('empty.pending')} description={t('empty.pending')} />;
  return (
    <div className="flex flex-col gap-2">
      {items
        .toSorted((a, b) => a.startsAt.localeCompare(b.startsAt))
        .map((item) => (
          <AppointmentCard key={item.id} item={item} pending detailQuery={detailQuery} />
        ))}
    </div>
  );
}
