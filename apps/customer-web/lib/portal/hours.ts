// Pure helpers of the public branch page: opening hours grouped by day, open/closed now and the
// upcoming closures, all in the spa display time zone (CLAUDE.md invariant 10). No React, no clock:
// callers pass `nowMs`.
import { DISPLAY_TIME_ZONE, parseHm, utcMsToLocal } from '@spamkt/shared';

/** One opening range of a branch; `weekday` is ISO (1 = Monday … 7 = Sunday), times 'HH:mm'. */
export interface HoursRow {
  weekday: number;
  opensAt: string;
  closesAt: string;
}

/** Consecutive days with the same ranges; `ranges` empty means closed ("Nghỉ"). */
export interface HoursGroup {
  from: number;
  to: number;
  ranges: string[];
}

const DAY_MS = 86_400_000;

/** '09:00' -> '9:00': the hour loses its leading zero, the minutes keep theirs. */
function shortHm(hm: string): string {
  return hm.replace(/^0(\d)/, '$1');
}

function rangesOf(rows: readonly HoursRow[], weekday: number): string[] {
  return rows
    .filter((row) => row.weekday === weekday)
    .sort((a, b) => parseHm(a.opensAt) - parseHm(b.opensAt))
    .map((row) => `${shortHm(row.opensAt)}–${shortHm(row.closesAt)}`);
}

/** Days 1 → 7, consecutive days with identical ranges merged into one group. */
export function groupOpeningHours(rows: readonly HoursRow[]): HoursGroup[] {
  const groups: HoursGroup[] = [];
  for (let weekday = 1; weekday <= 7; weekday += 1) {
    const ranges = rangesOf(rows, weekday);
    const last = groups[groups.length - 1];
    if (last !== undefined && last.ranges.join('|') === ranges.join('|')) {
      last.to = weekday;
    } else {
      groups.push({ from: weekday, to: weekday, ranges });
    }
  }
  return groups;
}

/**
 * Today's ISO weekday in Vietnam and whether a range of today contains the current minute; a
 * closure dated today (Vietnam date) closes the whole day.
 */
export function openState(
  rows: readonly HoursRow[],
  nowMs: number,
  closures: readonly { date: string }[] = [],
): { weekday: number; open: boolean } {
  const { date, isoWeekday, minutes } = utcMsToLocal(nowMs, DISPLAY_TIME_ZONE);
  if (closures.some((closure) => closure.date === date))
    return { weekday: isoWeekday, open: false };
  const open = rows.some(
    (row) =>
      row.weekday === isoWeekday &&
      parseHm(row.opensAt) <= minutes &&
      minutes < parseHm(row.closesAt),
  );
  return { weekday: isoWeekday, open };
}

/** 'YYYY-MM-DD' plus `days` calendar days (UTC arithmetic on a date-only value, no zone). */
function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Closures dated in [today in Vietnam, today + `days`), sorted ascending. */
export function upcomingClosures<T extends { date: string }>(
  closures: readonly T[],
  nowMs: number,
  days = 30,
): T[] {
  const today = utcMsToLocal(nowMs, DISPLAY_TIME_ZONE).date;
  const end = addDays(today, days);
  return closures
    .filter((closure) => closure.date >= today && closure.date < end)
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** '2027-01-01' -> '01/01/2027'. */
export function formatDateVn(date: string): string {
  const [y, m, d] = date.split('-');
  return `${d}/${m}/${y}`;
}
