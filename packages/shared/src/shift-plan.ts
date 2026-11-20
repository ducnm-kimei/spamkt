import { localDateTimeToUtcMs, parseHm, utcMsToLocal } from './booking-time.ts';

const DAY_MS = 86_400_000;

export interface TemplateSegment {
  startsLocal: string;
  endsLocal: string;
}

export interface PlannedShift {
  userId: string;
  workDate: string;
  startsAt: number;
  endsAt: number;
}

export interface SkippedDay {
  workDate: string;
  reason: 'already_has_shift';
}

interface PlanResult {
  planned: PlannedShift[];
  skipped: SkippedDay[];
}

interface PlanShiftsInput {
  userId: string;
  segments: readonly TemplateSegment[];
  dates: readonly string[];
  existingWorkDates: readonly string[];
  timeZone?: string;
}

function validateSegments(segments: readonly TemplateSegment[]): TemplateSegment[] {
  if (segments.length === 0) throw new RangeError('at least one shift segment is required');
  const parsed = segments
    .map((segment) => {
      const start = parseHm(segment.startsLocal);
      const end = parseHm(segment.endsLocal);
      if (end <= start) throw new RangeError('shift segment end must be after start');
      if (start % 5 !== 0 || end % 5 !== 0) {
        throw new RangeError('shift times must use five-minute increments');
      }
      return { segment, start, end };
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < parsed.length; i++) {
    if (parsed[i]!.start < parsed[i - 1]!.end) throw new RangeError('shift segments overlap');
  }
  return parsed.map(({ segment }) => segment);
}

function byDateAndStart(a: PlannedShift, b: PlannedShift): number {
  return a.startsAt - b.startsAt;
}

function byWorkDate(a: SkippedDay, b: SkippedDay): number {
  return a.workDate < b.workDate ? -1 : a.workDate > b.workDate ? 1 : 0;
}

function planDate(input: {
  userId: string;
  workDate: string;
  segments: readonly TemplateSegment[];
  exists: boolean;
  timeZone: string;
}): PlanResult {
  const segments = validateSegments(input.segments);
  if (input.exists) {
    return { planned: [], skipped: [{ workDate: input.workDate, reason: 'already_has_shift' }] };
  }
  const planned = segments.map((segment) => ({
    userId: input.userId,
    workDate: input.workDate,
    startsAt: localDateTimeToUtcMs(input.workDate, parseHm(segment.startsLocal), input.timeZone),
    endsAt: localDateTimeToUtcMs(input.workDate, parseHm(segment.endsLocal), input.timeZone),
  }));
  return { planned, skipped: [] };
}

export function planShifts(input: PlanShiftsInput): PlanResult {
  const segments = validateSegments(input.segments);
  const dates = [...new Set(input.dates)];
  const existing = new Set(input.existingWorkDates);
  const timeZone = input.timeZone ?? 'Asia/Ho_Chi_Minh';
  const planned: PlannedShift[] = [];
  const skipped: SkippedDay[] = [];
  for (const workDate of dates) {
    // Validate the calendar date even when this day will be skipped.
    localDateTimeToUtcMs(workDate, 0, timeZone);
    const result = planDate({
      userId: input.userId,
      workDate,
      segments,
      exists: existing.has(workDate),
      timeZone,
    });
    planned.push(...result.planned);
    skipped.push(...result.skipped);
  }
  return { planned: planned.sort(byDateAndStart), skipped: skipped.sort(byWorkDate) };
}

function calendarDate(date: string, timeZone: string): number {
  localDateTimeToUtcMs(date, 0, timeZone);
  const [year, month, day] = date.split('-').map(Number);
  return Date.UTC(year!, month! - 1, day!);
}

function formatCalendarDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function planRepeatWeeks(input: {
  userId: string;
  sourceWeekStart: string;
  sourceShifts: readonly { workDate: string; segments: readonly TemplateSegment[] }[];
  repeatWeeks: number;
  existingWorkDates: readonly string[];
  timeZone?: string;
}): PlanResult {
  if (!Number.isInteger(input.repeatWeeks) || input.repeatWeeks < 1 || input.repeatWeeks > 12) {
    throw new RangeError('repeatWeeks must be an integer from 1 to 12');
  }
  const timeZone = input.timeZone ?? 'Asia/Ho_Chi_Minh';
  const sourceWeekStartMs = calendarDate(input.sourceWeekStart, timeZone);
  if (
    utcMsToLocal(localDateTimeToUtcMs(input.sourceWeekStart, 0, timeZone), timeZone).isoWeekday !==
    1
  ) {
    throw new RangeError('sourceWeekStart must be a Monday');
  }

  const segmentsByDestination = new Map<string, TemplateSegment[]>();
  for (const source of input.sourceShifts) {
    const sourceDateMs = calendarDate(source.workDate, timeZone);
    if (sourceDateMs < sourceWeekStartMs || sourceDateMs >= sourceWeekStartMs + 7 * DAY_MS) {
      throw new RangeError('source shift date must be within source week');
    }
    validateSegments(source.segments);
    for (let week = 1; week <= input.repeatWeeks; week++) {
      const workDate = formatCalendarDate(sourceDateMs + week * 7 * DAY_MS);
      const destination = segmentsByDestination.get(workDate) ?? [];
      destination.push(...source.segments);
      segmentsByDestination.set(workDate, destination);
    }
  }

  const existing = new Set(input.existingWorkDates);
  const planned: PlannedShift[] = [];
  const skipped: SkippedDay[] = [];
  for (const [workDate, segments] of segmentsByDestination) {
    const result = planDate({
      userId: input.userId,
      workDate,
      segments,
      exists: existing.has(workDate),
      timeZone,
    });
    planned.push(...result.planned);
    skipped.push(...result.skipped);
  }
  return { planned: planned.sort(byDateAndStart), skipped: skipped.sort(byWorkDate) };
}
