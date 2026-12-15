'use client';

import { useTranslations } from 'use-intl';
import { cn } from '@/lib/utils';

export function dayLongLabel(date: string): string {
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
  }).format(new Date(`${date}T12:00:00+07:00`));
}

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

const weekdayKey = (date: string): (typeof WEEKDAYS)[number] =>
  WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()] ?? 'mon';

export function DayPicker({
  days,
  counts,
  value,
  today,
  onChange,
}: Readonly<{
  days: readonly string[];
  counts: ReadonlyMap<string, number>;
  value: string;
  today: string;
  onChange: (date: string) => void;
}>) {
  const t = useTranslations('schedule');
  return (
    <div
      role="group"
      aria-label={t('dayPicker.label')}
      className="grid w-full min-w-0 grid-cols-7 gap-0.5"
    >
      {days.map((d) => {
        const count = counts.get(d) ?? 0;
        const selected = d === value;
        const key = weekdayKey(d);
        const weekday = t(`dayPicker.weekday.${key}`);
        return (
          <button
            key={d}
            type="button"
            aria-pressed={selected}
            aria-current={d === today ? 'date' : undefined}
            aria-label={t('dayPicker.chip', { weekday, day: dayLongLabel(d), count })}
            onClick={() => onChange(d)}
            className={cn(
              'flex min-h-14 min-w-0 flex-col items-center justify-center rounded-control border px-0.5 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-brand',
              selected
                ? 'border-brand bg-brand text-brand-ink'
                : 'border-line bg-surface-raised text-ink hover:bg-brand-soft',
            )}
          >
            <span aria-hidden="true" className="text-xs">
              {weekday}
            </span>
            <span
              aria-hidden="true"
              className={cn('text-sm font-semibold', d === today && 'underline')}
            >
              {d.slice(8)}
            </span>
            {count > 0 ? (
              <span aria-hidden="true" className="h-4 text-xs">
                {count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
