'use client';

import { useQuery } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useMe } from '@/lib/auth/use-me';
import { useRealtimeSync } from '@/lib/realtime/realtime-provider';

export type MySchedule = components['schemas']['MyScheduleDto'];
export type ScheduleTimeOff = MySchedule['timeOff'][number];
export type ScheduleRow = {
  date: string;
  ranges: string[];
  leave: 'approved' | 'pending' | null;
};

export const SCHEDULE_DAYS = 14;
const DAY_MS = 86_400_000;
export const addDays = (date: string, days: number) =>
  new Date(Date.parse(date) + DAY_MS * days).toISOString().slice(0, 10);

const clock = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function scheduleWindow(today: string) {
  return { from: today, to: addDays(today, SCHEDULE_DAYS - 1) };
}

export function buildScheduleRows(input: {
  from: string;
  days: MySchedule['days'];
  timeOff: MySchedule['timeOff'];
}): ScheduleRow[] {
  return Array.from({ length: SCHEDULE_DAYS }, (_, index) => {
    const date = addDays(input.from, index);
    const dayStart = Date.parse(`${date}T00:00:00+07:00`);
    const dayEnd = dayStart + DAY_MS;
    const ranges = input.days
      .filter((day) => day.date === date)
      .flatMap((day) => day.segments)
      .map((segment) => ({ start: Date.parse(segment.startsAt), end: Date.parse(segment.endsAt) }))
      .sort((a, b) => a.start - b.start)
      .map((s) => `${clock.format(new Date(s.start))}–${clock.format(new Date(s.end))}`);
    const overlapping = input.timeOff.filter(
      (item) => Date.parse(item.startsAt) < dayEnd && Date.parse(item.endsAt) > dayStart,
    );
    const leave = overlapping.some((item) => item.status === 'approved')
      ? 'approved'
      : overlapping.some((item) => item.status === 'pending')
        ? 'pending'
        : null;
    return { date, ranges, leave };
  });
}

export function weekdayIndex(date: string): number {
  return (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7;
}

export function weekStart(date: string): string {
  return addDays(date, -weekdayIndex(date));
}

export type WeekCell = { date: string; inWindow: boolean };
export type ScheduleWeek = { start: string; cells: WeekCell[] };

export function windowWeeks(from: string, days = SCHEDULE_DAYS): ScheduleWeek[] {
  const last = addDays(from, days - 1);
  const lastStart = weekStart(last);
  const weeks: ScheduleWeek[] = [];
  for (let start = weekStart(from); start <= lastStart; start = addDays(start, 7)) {
    weeks.push({
      start,
      cells: Array.from({ length: 7 }, (_, i) => {
        const date = addDays(start, i);
        return { date, inWindow: date >= from && date <= last };
      }),
    });
  }
  return weeks;
}

export function shiftWeek(
  weeks: readonly ScheduleWeek[],
  selected: string,
  dir: -1 | 1,
): string | null {
  const index = weeks.findIndex((week) => week.cells.some((cell) => cell.date === selected));
  const target = weeks[index + dir];
  if (index < 0 || !target) return null;
  const column = weekdayIndex(selected);
  const same = target.cells[column];
  if (same?.inWindow) return same.date;
  let best: { date: string; gap: number } | null = null;
  target.cells.forEach((cell, i) => {
    const gap = Math.abs(i - column);
    if (cell.inWindow && (!best || gap < best.gap)) best = { date: cell.date, gap };
  });
  return (best as { date: string } | null)?.date ?? null;
}

export function isEmptyRow(row: ScheduleRow, busy: ReadonlySet<string>): boolean {
  return row.ranges.length === 0 && row.leave === null && !busy.has(row.date);
}

export function groupEmptyRuns(
  rows: readonly ScheduleRow[],
  busy: ReadonlySet<string> = new Set(),
): { from: string; to: string }[] {
  const runs: { from: string; to: string }[] = [];
  let current: string[] = [];
  const flush = () => {
    const first = current[0];
    const last = current[current.length - 1];
    if (first && last && current.length >= 3) runs.push({ from: first, to: last });
    current = [];
  };
  for (const row of rows) {
    if (isEmptyRow(row, busy)) current.push(row.date);
    else flush();
  }
  flush();
  return runs;
}

export function formatRunRange(from: string, to: string): string {
  const [, m1, d1] = from.split('-').map(Number);
  const [, m2, d2] = to.split('-').map(Number);
  return m1 === m2 ? `${d1}–${d2}/${m2}` : `${d1}/${m1}–${d2}/${m2}`;
}

export function useMySchedule(window: { from: string; to: string }) {
  const session = useAuthSession();
  const userId = useMe().data?.user.id;
  const query = useQuery({
    queryKey: ['my-schedule', userId, window.from, window.to],
    enabled: userId !== undefined,
    queryFn: ({ signal }) =>
      unwrap(session.api().GET('/me/schedule', { params: { query: window }, signal })),
  });
  const { refetch } = query;
  useRealtimeSync(['shift.changed', 'time_off.changed'], () => {
    void refetch();
  });
  return query;
}
