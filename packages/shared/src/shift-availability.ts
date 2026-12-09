import type { TimeInterval } from './booking-availability.ts';
import { localDateTimeToUtcMs, localDayUtcRange, parseHm, utcMsToLocal } from './booking-time.ts';

export interface ShiftSegment extends TimeInterval {
  userId: string;
  branchId: string;
}

export interface WeeklyScheduleSegment {
  userId: string;
  branchId: string;
  /** ISO weekday, 1 = Monday ... 7 = Sunday. */
  weekday: number;
  /** Wall-clock 'HH:MM' in the branch zone; startsLocal < endsLocal, same day. */
  startsLocal: string;
  endsLocal: string;
}

export interface TimeOffWindow extends TimeInterval {
  userId: string;
  status: string;
}

export interface AffectedAppointmentInput {
  id: string;
  status: string;
  performerUserId: string | null;
  startsAt: number;
  blockedUntil: number;
}

const byStart = (a: TimeInterval, b: TimeInterval): number =>
  a.startMs - b.startMs || a.endMs - b.endMs;

/** Returns sorted, disjoint intervals without modifying the input. */
export function mergeIntervals(intervals: readonly TimeInterval[]): TimeInterval[] {
  const sorted = intervals
    .filter((interval) => interval.startMs < interval.endMs)
    .map((interval) => ({ startMs: interval.startMs, endMs: interval.endMs }))
    .sort(byStart);
  const merged: TimeInterval[] = [];
  for (const interval of sorted) {
    const previous = merged.at(-1);
    if (previous && interval.startMs <= previous.endMs) {
      previous.endMs = Math.max(previous.endMs, interval.endMs);
    } else {
      merged.push(interval);
    }
  }
  return merged;
}

/** Subtracts the union of `minus` from the union of `from`, using half-open intervals. */
export function subtractIntervals(
  from: readonly TimeInterval[],
  minus: readonly TimeInterval[],
): TimeInterval[] {
  const sources = mergeIntervals(from);
  const exclusions = mergeIntervals(minus);
  const result: TimeInterval[] = [];
  let exclusionIndex = 0;
  for (const source of sources) {
    let cursor = source.startMs;
    while (exclusionIndex < exclusions.length && exclusions[exclusionIndex]!.endMs <= cursor) {
      exclusionIndex++;
    }
    for (let i = exclusionIndex; i < exclusions.length; i++) {
      const exclusion = exclusions[i]!;
      if (exclusion.startMs >= source.endMs) break;
      if (exclusion.startMs > cursor) {
        result.push({ startMs: cursor, endMs: Math.min(exclusion.startMs, source.endMs) });
      }
      cursor = Math.max(cursor, exclusion.endMs);
      if (cursor >= source.endMs) break;
    }
    if (cursor < source.endMs) result.push({ startMs: cursor, endMs: source.endMs });
  }
  return mergeIntervals(result);
}

/** Returns the sorted intersection of two interval unions. */
export function intersectIntervals(
  a: readonly TimeInterval[],
  b: readonly TimeInterval[],
): TimeInterval[] {
  const left = mergeIntervals(a);
  const right = mergeIntervals(b);
  const result: TimeInterval[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const startMs = Math.max(left[i]!.startMs, right[j]!.startMs);
    const endMs = Math.min(left[i]!.endMs, right[j]!.endMs);
    if (startMs < endMs) result.push({ startMs, endMs });
    if (left[i]!.endMs <= right[j]!.endMs) i++;
    else j++;
  }
  return mergeIntervals(result);
}

/** Local calendar dates (YYYY-MM-DD) touched by [fromMs, toMs), ascending, no duplicates. */
export function localDatesCovering(
  fromMs: number,
  toMs: number,
  timeZone = 'Asia/Ho_Chi_Minh',
): string[] {
  if (fromMs >= toMs) return [];
  const last = utcMsToLocal(toMs - 1, timeZone).date;
  const dates: string[] = [];
  let date = utcMsToLocal(fromMs, timeZone).date;
  for (;;) {
    dates.push(date);
    if (date >= last) break;
    if (dates.length > 400) throw new RangeError('range covers more than 400 days');
    const [, endMs] = localDayUtcRange(date, timeZone);
    date = utcMsToLocal(endMs, timeZone).date;
  }
  return dates;
}

export function buildShiftPresence(input: {
  branchId: string;
  shifts: readonly ShiftSegment[];
  timeOff: readonly TimeOffWindow[];
  weekly?: readonly WeeklyScheduleSegment[];
  dates?: readonly string[];
  timeZone?: string;
}): Record<string, TimeInterval[]> {
  const shiftsByUser = new Map<string, TimeInterval[]>();
  for (const shift of input.shifts) {
    if (shift.branchId !== input.branchId) continue;
    const intervals = shiftsByUser.get(shift.userId) ?? [];
    intervals.push({ startMs: shift.startMs, endMs: shift.endMs });
    shiftsByUser.set(shift.userId, intervals);
  }

  const weekly = input.weekly ?? [];
  if (weekly.length > 0) {
    if (input.dates === undefined) throw new RangeError('dates required with weekly');
    const zone = input.timeZone ?? 'Asia/Ho_Chi_Minh';
    const planned = new Set<string>();
    for (const shift of input.shifts) {
      planned.add(`${shift.userId}|${utcMsToLocal(shift.startMs, zone).date}`);
    }
    for (const date of input.dates) {
      const isoWeekday = utcMsToLocal(localDateTimeToUtcMs(date, 0, zone), zone).isoWeekday;
      for (const seg of weekly) {
        if (seg.branchId !== input.branchId || seg.weekday !== isoWeekday) continue;
        if (planned.has(`${seg.userId}|${date}`)) continue;
        const intervals = shiftsByUser.get(seg.userId) ?? [];
        intervals.push({
          startMs: localDateTimeToUtcMs(date, parseHm(seg.startsLocal), zone),
          endMs: localDateTimeToUtcMs(date, parseHm(seg.endsLocal), zone),
        });
        shiftsByUser.set(seg.userId, intervals);
      }
    }
  }

  const leaveByUser = new Map<string, TimeInterval[]>();
  for (const leave of input.timeOff) {
    if (leave.status !== 'approved') continue;
    const intervals = leaveByUser.get(leave.userId) ?? [];
    intervals.push({ startMs: leave.startMs, endMs: leave.endMs });
    leaveByUser.set(leave.userId, intervals);
  }

  const presence: Record<string, TimeInterval[]> = {};
  for (const [userId, shifts] of shiftsByUser) {
    presence[userId] = subtractIntervals(shifts, leaveByUser.get(userId) ?? []);
  }
  return presence;
}

export function findAffectedAppointments(input: {
  useShifts: boolean;
  branchId: string;
  shifts: readonly ShiftSegment[];
  timeOff: readonly TimeOffWindow[];
  weekly?: readonly WeeklyScheduleSegment[];
  dates?: readonly string[];
  timeZone?: string;
  appointments: readonly AffectedAppointmentInput[];
}): { appointmentId: string; reason: 'off_shift' | 'time_off' }[] {
  if (!input.useShifts) return [];
  const presence = buildShiftPresence(input);
  const occupyingStatuses = new Set(['pending', 'confirmed', 'checked_in']);
  const affected: { appointmentId: string; reason: 'off_shift' | 'time_off' }[] = [];
  for (const appointment of input.appointments) {
    const userId = appointment.performerUserId;
    if (userId === null || !occupyingStatuses.has(appointment.status)) continue;
    const overlapsApprovedLeave = input.timeOff.some(
      (leave) =>
        leave.userId === userId &&
        leave.status === 'approved' &&
        leave.startMs < appointment.blockedUntil &&
        leave.endMs > appointment.startsAt,
    );
    if (overlapsApprovedLeave) {
      affected.push({ appointmentId: appointment.id, reason: 'time_off' });
      continue;
    }
    const intervals = presence[userId] ?? [];
    if (
      !intervals.some(
        (interval) =>
          interval.startMs <= appointment.startsAt && appointment.blockedUntil <= interval.endMs,
      )
    ) {
      affected.push({ appointmentId: appointment.id, reason: 'off_shift' });
    }
  }
  return affected.sort((a, b) =>
    a.appointmentId < b.appointmentId ? -1 : a.appointmentId > b.appointmentId ? 1 : 0,
  );
}
