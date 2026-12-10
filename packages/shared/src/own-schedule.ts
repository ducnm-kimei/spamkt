import { localDateTimeToUtcMs, parseHm, utcMsToLocal } from './booking-time.ts';
import { mergeIntervals } from './shift-availability.ts';

export interface OwnScheduleDay {
  date: string;
  branchId: string;
  source: 'exception' | 'weekly';
  segments: { startMs: number; endMs: number }[];
}

export function buildOwnScheduleDays(input: {
  dates: readonly string[];
  shifts: readonly { branchId: string; startMs: number; endMs: number }[];
  weekly: readonly {
    branchId: string;
    weekday: number;
    startsLocal: string;
    endsLocal: string;
  }[];
  timeZone?: string;
}): OwnScheduleDay[] {
  const zone = input.timeZone ?? 'Asia/Ho_Chi_Minh';
  const dates = new Set(input.dates);
  const shiftsByDate = new Map<string, { branchId: string; startMs: number; endMs: number }[]>();
  for (const shift of input.shifts) {
    const date = utcMsToLocal(shift.startMs, zone).date;
    if (!dates.has(date)) continue;
    const rows = shiftsByDate.get(date) ?? [];
    rows.push(shift);
    shiftsByDate.set(date, rows);
  }

  const days: OwnScheduleDay[] = [];
  for (const date of input.dates) {
    const exceptionRows = shiftsByDate.get(date);
    if (exceptionRows !== undefined) {
      const byBranch = new Map<string, { startMs: number; endMs: number }[]>();
      for (const shift of exceptionRows) {
        const segments = byBranch.get(shift.branchId) ?? [];
        segments.push({ startMs: shift.startMs, endMs: shift.endMs });
        byBranch.set(shift.branchId, segments);
      }
      for (const [branchId, segments] of byBranch) {
        const merged = mergeIntervals(segments);
        if (merged.length > 0) days.push({ date, branchId, source: 'exception', segments: merged });
      }
      continue;
    }

    const isoWeekday = utcMsToLocal(localDateTimeToUtcMs(date, 0, zone), zone).isoWeekday;
    const byBranch = new Map<string, { startMs: number; endMs: number }[]>();
    for (const row of input.weekly) {
      if (row.weekday !== isoWeekday) continue;
      const segments = byBranch.get(row.branchId) ?? [];
      segments.push({
        startMs: localDateTimeToUtcMs(date, parseHm(row.startsLocal), zone),
        endMs: localDateTimeToUtcMs(date, parseHm(row.endsLocal), zone),
      });
      byBranch.set(row.branchId, segments);
    }
    for (const [branchId, segments] of byBranch) {
      const merged = mergeIntervals(segments);
      if (merged.length > 0) days.push({ date, branchId, source: 'weekly', segments: merged });
    }
  }

  return days.sort((a, b) => a.date.localeCompare(b.date) || a.branchId.localeCompare(b.branchId));
}
