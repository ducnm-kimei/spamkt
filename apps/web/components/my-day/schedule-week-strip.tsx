'use client';

import { useTranslations } from 'use-intl';
import { dayLongLabel } from '@/components/shifts/day-picker';
import { Button } from '@/components/ui/button';
import {
  addDays,
  formatRunRange,
  shiftWeek,
  weekdayIndex,
  type ScheduleRow,
  type ScheduleWeek,
} from '@/lib/my-day/schedule';
import { cn } from '@/lib/utils';

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export function ScheduleWeekStrip({
  weeks,
  rows,
  selected,
  today,
  appointmentDates,
  onSelect,
}: Readonly<{
  weeks: readonly ScheduleWeek[];
  rows: ReadonlyMap<string, ScheduleRow>;
  selected: string;
  today: string;
  appointmentDates: ReadonlyMap<string, number>;
  onSelect: (date: string) => void;
}>) {
  const t = useTranslations('myDay');
  const tw = useTranslations('schedule');
  const week = weeks.find((w) => w.cells.some((c) => c.date === selected)) ?? weeks[0];
  if (!week) return null;
  const prev = shiftWeek(weeks, selected, -1);
  const next = shiftWeek(weeks, selected, 1);
  const navClass = 'min-h-11 min-w-11';
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="outline"
            className={navClass}
            aria-label={t('prevWeek')}
            disabled={prev === null}
            onClick={() => prev && onSelect(prev)}
          >
            <span aria-hidden="true">‹</span>
          </Button>
          <span aria-live="polite" className="px-2 text-sm font-medium">
            {t('weekLabel', { range: formatRunRange(week.start, addDays(week.start, 6)) })}
          </span>
          <Button
            type="button"
            variant="outline"
            className={navClass}
            aria-label={t('nextWeek')}
            disabled={next === null}
            onClick={() => next && onSelect(next)}
          >
            <span aria-hidden="true">›</span>
          </Button>
        </div>
        {selected !== today ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onSelect(today)}
          >
            {t('backToToday')}
          </Button>
        ) : null}
      </div>
      <div
        role="group"
        aria-label={t('dayStrip')}
        className="grid w-full min-w-0 grid-cols-7 gap-0.5"
      >
        {week.cells.map((cell) => {
          const date = cell.date;
          const row = rows.get(date);
          const appointments = appointmentDates.get(date) ?? 0;
          const isSelected = date === selected;
          const weekday = tw(`dayPicker.weekday.${WEEKDAYS[weekdayIndex(date)] ?? 'mon'}`);
          const parts: string[] = [];
          if (!cell.inWindow) parts.push(t('chipOutside'));
          else {
            if (row && row.ranges.length > 0)
              parts.push(t('chipShifts', { count: row.ranges.length }));
            if (row?.leave === 'approved') parts.push(t('leaveApproved').toLowerCase());
            if (row?.leave === 'pending') parts.push(t('leavePending').toLowerCase());
            if (appointments > 0) parts.push(t('chipAppointments', { count: appointments }));
            if (parts.length === 0) parts.push(t('chipEmpty'));
          }
          const marked =
            cell.inWindow &&
            ((row?.ranges.length ?? 0) > 0 || row?.leave != null || appointments > 0);
          return (
            <button
              key={date}
              type="button"
              disabled={!cell.inWindow}
              aria-pressed={isSelected}
              aria-current={date === today ? 'date' : undefined}
              aria-label={t('dayChip', {
                weekday,
                day: dayLongLabel(date),
                summary: parts.join(', '),
              })}
              onClick={() => onSelect(date)}
              className={cn(
                'flex min-h-14 min-w-0 flex-col items-center justify-center rounded-control border px-0.5 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-brand',
                isSelected
                  ? 'border-brand bg-brand text-brand-ink'
                  : 'border-line bg-surface-raised text-ink hover:bg-brand-soft',
                !cell.inWindow && 'opacity-40',
              )}
            >
              <span aria-hidden="true" className="text-xs">
                {weekday}
              </span>
              <span
                aria-hidden="true"
                className={cn('text-sm font-semibold', date === today && 'underline')}
              >
                {date.slice(8)}
              </span>
              <span aria-hidden="true" className="flex h-4 items-center">
                {marked ? <span className="size-1.5 rounded-full bg-current" /> : null}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
