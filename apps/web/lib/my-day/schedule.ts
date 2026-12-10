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
const addDays = (date: string, days: number) =>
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
