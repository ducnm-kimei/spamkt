import { DISPLAY_TIME_ZONE } from '@spamkt/shared';

/** Milliseconds a hold has left; an unreadable expiry counts as expired. */
export function holdRemainingMs(expiresAt: string, nowMs: number): number {
  const diff = Date.parse(expiresAt) - nowMs;
  return Number.isNaN(diff) ? 0 : Math.max(0, diff);
}

export function isHoldExpired(expiresAt: string, nowMs: number): boolean {
  return holdRemainingMs(expiresAt, nowMs) === 0;
}

/** 901000 -> "15:01"; 1 -> "0:01"; 0 or less -> "0:00". */
export function formatClock(ms: number): string {
  const total = ms <= 0 ? 0 : Math.ceil(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** The one-off spoken notice when the clock crosses one minute left or reaches zero. */
export function clockAnnouncement(prevMs: number, nowMs: number): 'oneMinute' | 'expired' | null {
  if (prevMs > 60_000 && nowMs <= 60_000) return 'oneMinute';
  if (prevMs > 0 && nowMs <= 0) return 'expired';
  return null;
}

const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: DISPLAY_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const timeFormat = new Intl.DateTimeFormat('vi-VN', {
  timeZone: DISPLAY_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** The calendar date (YYYY-MM-DD) of an instant in Vietnam. */
export function vnDate(iso: string): string {
  return dateFormat.format(new Date(iso));
}

/** The wall-clock time (HH:mm) of an instant in Vietnam. */
export function vnTime(iso: string): string {
  return timeFormat.format(new Date(iso));
}

/** `count` consecutive Vietnam dates starting with the date of `nowMs`. */
export function dayStrip(nowMs: number, count: number): string[] {
  const [y, m, d] = vnDate(new Date(nowMs).toISOString()).split('-').map(Number) as [
    number,
    number,
    number,
  ];
  return Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10),
  );
}

const WEEKDAYS = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'] as const;

export function dayLabel(date: string): { weekday: string; day: string; month: string } {
  const at = new Date(`${date}T00:00:00Z`);
  return {
    weekday: WEEKDAYS[at.getUTCDay()]!,
    day: String(at.getUTCDate()),
    month: String(at.getUTCMonth() + 1),
  };
}
