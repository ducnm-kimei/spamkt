'use client';

import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import {
  localDate,
  groupByPerformer,
  overlappingIds,
  weekCells,
  type Appointment,
} from '@/lib/appointments/model';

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

function AppointmentCard({
  item,
  pending = false,
  overlap = false,
  detailQuery = '',
}: Readonly<{ item: Appointment; pending?: boolean; overlap?: boolean; detailQuery?: string }>) {
  const t = useTranslations('appointments');
  return (
    <Link
      href={`/lich-hen?${new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(detailQuery)), id: item.id }).toString()}`}
      className="block rounded-card border border-line bg-surface-raised p-3 text-ink hover:border-brand focus-visible:outline-2 focus-visible:outline-brand"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">
          {formatTime(item.startsAt)}–{formatTime(item.endsAt)}
        </span>
        <span className="flex flex-wrap items-center gap-1">
          {overlap ? <Badge tone="warning">{t('overlapBadge')}</Badge> : null}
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
      <p className="mt-2 font-medium text-ink">{item.customer.name}</p>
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
  onSelectDay,
}: Readonly<{
  items: Appointment[];
  date: string;
  detailQuery?: string;
  onSelectDay: (date: string) => void;
}>) {
  const t = useTranslations('appointments');
  const monday = new Date(`${date}T12:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const days = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(monday);
    day.setUTCDate(day.getUTCDate() + index);
    return day.toISOString().slice(0, 10);
  });
  const cells = weekCells(items);
  return (
    <div className="overflow-x-auto">
      <div className="grid min-w-[840px] grid-cols-7 gap-2">
        {days.map((day) => {
          const cell = cells.get(day);
          return (
            <button
              key={day}
              type="button"
              onClick={() => onSelectDay(day)}
              className="min-h-40 rounded-card border border-line bg-surface p-2 text-left hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-brand"
            >
              <span className="block border-b border-line pb-2 text-sm font-semibold">
                {formatDay(day)}
              </span>
              <span className="block py-1 text-xs text-ink-muted">
                {t('week.count', { count: cell?.count ?? 0 })}
              </span>
              {cell?.items.map((item) => (
                <span key={item.id} className="block truncate text-xs">
                  {formatTime(item.startsAt)} · {item.performerName ?? t('unassigned')}:{' '}
                  {item.customer.name}
                </span>
              ))}
              {cell && cell.more > 0 ? (
                <span className="text-xs font-semibold text-brand">
                  {t('week.more', { count: cell.more })}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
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
