import { isOccupyingStatus } from '@spamkt/shared';
import type { components } from '@/lib/api/schema';

export type AppointmentTab = 'ngay' | 'tuan' | 'cho-duyet';
export type Appointment = Omit<
  components['schemas']['AppointmentDto'],
  'customer' | 'status' | 'performerUserId' | 'performerName'
> & {
  customer: { id: string | null; name: string };
  status:
    | 'pending'
    | 'proposed'
    | 'confirmed'
    | 'rejected'
    | 'checked_in'
    | 'in_progress'
    | 'completed'
    | 'cancelled'
    | 'no_show';
  performerUserId: string | null;
  performerName: string | null;
};
export type AppointmentColumn<T> = {
  id: string | null;
  name: string;
  items: T[];
};

export const todayInVietnam = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

const validDate = (value: string | undefined): value is string => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
};

export function parseTab(raw: string | null, canApprove: boolean): AppointmentTab {
  if (raw === 'cho-duyet') return canApprove ? 'cho-duyet' : 'ngay';
  return raw === 'tuan' ? 'tuan' : 'ngay';
}

export function parseDate(raw: string | null | undefined, today: string): string {
  const value = raw ?? undefined;
  return validDate(value) ? value : today;
}

function vietnamMidnight(date: string): number {
  return new Date(`${date}T00:00:00.000+07:00`).valueOf();
}

function isoDay(timestamp: number): string {
  return new Date(timestamp + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function dayRange(date: string) {
  const from = vietnamMidnight(date);
  return { from: new Date(from).toISOString(), to: new Date(from + 86_400_000).toISOString() };
}

export function weekRange(date: string) {
  const calendarDay = new Date(`${date}T00:00:00Z`);
  const weekday = (calendarDay.getUTCDay() + 6) % 7;
  calendarDay.setUTCDate(calendarDay.getUTCDate() - weekday);
  const monday = calendarDay.toISOString().slice(0, 10);
  const { from } = dayRange(monday);
  const end = dayRange(isoDay(vietnamMidnight(monday) + 6 * 86_400_000)).to;
  return { from, to: end };
}

export function localDate(instant: string): string {
  return isoDay(new Date(instant).valueOf());
}

export function groupByPerformer<
  T extends { performerUserId: string | null; performerName: string | null; startsAt: string },
>(items: readonly T[]): AppointmentColumn<T>[] {
  const groups = new Map<string | null, AppointmentColumn<T>>();
  for (const appointment of items) {
    const key = appointment.performerUserId;
    const group = groups.get(key) ?? {
      id: key,
      name: key === null ? 'Chưa gán' : (appointment.performerName ?? 'Nhân viên'),
      items: [],
    };
    group.items.push(appointment);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    items: group.items.toSorted((a, b) => a.startsAt.localeCompare(b.startsAt)),
  }));
}

export function weekCells<T extends { startsAt: string }>(items: readonly T[]) {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const date = localDate(item.startsAt);
    grouped.set(date, [...(grouped.get(date) ?? []), item]);
  }
  return new Map(
    [...grouped].map(([date, appointments]) => {
      const sorted = appointments.toSorted((a, b) => a.startsAt.localeCompare(b.startsAt));
      return [
        date,
        { items: sorted.slice(0, 3), more: Math.max(0, sorted.length - 3), count: sorted.length },
      ];
    }),
  );
}

/** Ids of occupying appointments of one performer whose [start, blockedUntil) windows overlap. */
export function overlappingIds(
  items: readonly Pick<
    Appointment,
    'id' | 'status' | 'performerUserId' | 'startsAt' | 'blockedUntil'
  >[],
): Set<string> {
  const byPerformer = new Map<string, { id: string; start: number; end: number }[]>();
  for (const item of items) {
    if (!isOccupyingStatus(item.status) || item.performerUserId === null) continue;
    const list = byPerformer.get(item.performerUserId) ?? [];
    list.push({
      id: item.id,
      start: Date.parse(item.startsAt),
      end: Date.parse(item.blockedUntil),
    });
    byPerformer.set(item.performerUserId, list);
  }
  const result = new Set<string>();
  for (const list of byPerformer.values()) {
    for (const [index, a] of list.entries()) {
      for (const b of list.slice(index + 1)) {
        if (a.start < b.end && b.start < a.end) {
          result.add(a.id);
          result.add(b.id);
        }
      }
    }
  }
  return result;
}
