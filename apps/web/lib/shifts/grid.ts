import type { components } from '@/lib/api/schema';
import { localDate, type Appointment } from '@/lib/appointments/model';

export type ShiftDto = components['schemas']['ShiftDto'];
export type ShiftListDto = components['schemas']['ShiftListDto'];
export type Performer = ShiftListDto['performers'][number];
export const ROSTER_ROLES = ['tat-ca', 'nguoi-lam', 'nhan-vien-khac'] as const;
export type RosterRole = (typeof ROSTER_ROLES)[number];

export const parseRosterRole = (raw: string | null): RosterRole =>
  ROSTER_ROLES.find((role) => role === raw) ?? 'tat-ca';

export function filterRoster<T extends Pick<Performer, 'isPerformer'>>(
  roster: readonly T[],
  role: RosterRole,
): T[] {
  return role === 'tat-ca'
    ? [...roster]
    : roster.filter((p) => (role === 'nguoi-lam' ? p.isPerformer : !p.isPerformer));
}

export type TimeOffItem = Pick<
  components['schemas']['TimeOffItemDto'],
  'userId' | 'startsAt' | 'endsAt' | 'allDay' | 'status'
>;
export type ShiftSegment = Pick<ShiftDto, 'userId' | 'workDate' | 'startsAt' | 'endsAt'>;
export type ShiftRow = ShiftSegment & Pick<ShiftDto, 'version'>;
export type GridAppointment = Pick<
  Appointment,
  'id' | 'startsAt' | 'endsAt' | 'status' | 'performerUserId'
>;

export const STEP = 30;
const DAY_MIN = 1440;
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;

export type CellState = 'time_off' | 'time_off_pending' | 'off_shift' | 'worked';
export type GridRow = { startMin: number; label: string };

/** Minutes since Vietnam midnight of the instant's own Vietnam date. */
export function vnMinutes(iso: string): number {
  const ms = new Date(iso).valueOf() + VN_OFFSET_MS;
  return Math.floor((((ms % 86_400_000) + 86_400_000) % 86_400_000) / MINUTE_MS);
}

export const minuteLabel = (min: number): string =>
  `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** Instant of `minutes` after Vietnam midnight of `date`, as epoch ms. */
function vnInstant(date: string, minutes: number): number {
  return new Date(`${date}T00:00:00.000+07:00`).valueOf() + minutes * MINUTE_MS;
}

/** Minutes of the end instant counted from Vietnam midnight of `date` (can reach 1440 or more). */
function endMinutes(date: string, iso: string): number {
  return Math.round((new Date(iso).valueOf() - vnInstant(date, 0)) / MINUTE_MS);
}

const overlaps = (aFrom: number, aTo: number, bFrom: number, bTo: number) =>
  aFrom < bTo && bFrom < aTo;

export function gridRows(
  date: string,
  shifts: readonly ShiftSegment[],
  appts: readonly GridAppointment[],
): GridRow[] {
  let first = 8 * 60;
  let last = 20 * 60;
  for (const item of [...shifts, ...appts]) {
    if (localDate(item.startsAt) !== date) continue;
    first = Math.min(first, Math.floor(vnMinutes(item.startsAt) / STEP) * STEP);
    last = Math.max(
      last,
      Math.min(DAY_MIN, Math.ceil(endMinutes(date, item.endsAt) / STEP) * STEP),
    );
  }
  const rows: GridRow[] = [];
  for (let startMin = first; startMin < last; startMin += STEP)
    rows.push({ startMin, label: minuteLabel(startMin) });
  return rows;
}

export function cellState(
  cell: { userId: string; date: string; rowStartMin: number },
  shifts: readonly ShiftSegment[],
  timeOff: readonly TimeOffItem[],
): CellState {
  const from = vnInstant(cell.date, cell.rowStartMin);
  const to = from + STEP * MINUTE_MS;
  const hits = (item: { startsAt: string; endsAt: string }) =>
    overlaps(from, to, new Date(item.startsAt).valueOf(), new Date(item.endsAt).valueOf());
  const off = timeOff.filter(
    (item) =>
      item.userId === cell.userId &&
      (item.status === 'approved' || item.status === 'pending') &&
      hits(item),
  );
  if (off.some((item) => item.status === 'approved')) return 'time_off';
  if (off.length > 0) return 'time_off_pending';
  return shifts.some((shift) => shift.userId === cell.userId && hits(shift))
    ? 'worked'
    : 'off_shift';
}

export function placeAppointment(a: Pick<GridAppointment, 'startsAt' | 'endsAt'>): {
  rowStartMin: number;
  span: number;
} {
  const start = vnMinutes(a.startsAt);
  const length = (new Date(a.endsAt).valueOf() - new Date(a.startsAt).valueOf()) / MINUTE_MS;
  return {
    rowStartMin: Math.floor(start / STEP) * STEP,
    span: Math.max(1, Math.ceil(length / STEP)),
  };
}

export const HIDDEN_APPOINTMENT_STATUSES: ReadonlySet<string> = new Set([
  'cancelled',
  'rejected',
  'no_show',
]);
export const visibleAppointment = (a: Pick<GridAppointment, 'status'>) =>
  !HIDDEN_APPOINTMENT_STATUSES.has(a.status);
export const activeTimeOff = (items: readonly TimeOffItem[]) =>
  items.filter((item) => item.status === 'approved' || item.status === 'pending');

export type WeekDay = { date: string; labels: string[]; off: boolean };
export type WeekRow = { userId: string; name: string; days: WeekDay[] };

export function weekDates(monday: string): string[] {
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(`${monday}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i);
    return d.toISOString().slice(0, 10);
  });
}

export function mondayOf(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

export type WeekPick = { anchor: string; day: string };

export function pickWeekDay(days: readonly string[], pick: WeekPick | null, date: string): string {
  if (pick && pick.anchor === date && days.includes(pick.day)) return pick.day;
  return days.includes(date) ? date : (days[0] ?? date);
}

export const segmentLabel = (s: Pick<ShiftSegment, 'startsAt' | 'endsAt'>) =>
  `${minuteLabel(vnMinutes(s.startsAt))}–${minuteLabel(vnMinutes(s.endsAt))}`;

export function weekMatrix(
  roster: readonly Performer[],
  shifts: readonly ShiftSegment[],
  mondayDate: string,
): WeekRow[] {
  const dates = weekDates(mondayDate);
  return roster.map((person) => ({
    userId: person.userId,
    name: person.displayName,
    days: dates.map((date) => {
      const labels = shifts
        .filter((s) => s.userId === person.userId && localDate(s.startsAt) === date)
        .toSorted((a, b) => a.startsAt.localeCompare(b.startsAt))
        .map(segmentLabel);
      return { date, labels, off: labels.length === 0 };
    }),
  }));
}

export type MobileEntry =
  | { kind: 'shift'; startsAt: string; endsAt: string }
  | { kind: 'time_off' | 'time_off_pending'; startsAt: string; endsAt: string; allDay: boolean }
  | { kind: 'appointment'; startsAt: string; endsAt: string; appointment: Appointment };
export type MobilePerson = {
  userId: string | null;
  name: string;
  state: CellState;
  entries: MobileEntry[];
};

export function mobileEntries(
  roster: readonly Performer[],
  shifts: readonly ShiftSegment[],
  timeOff: readonly TimeOffItem[],
  appts: readonly Appointment[],
  date: string,
  unassignedName = '',
): MobilePerson[] {
  const dayStart = vnInstant(date, 0);
  const dayEnd = dayStart + DAY_MIN * MINUTE_MS;
  const onDay = (item: { startsAt: string; endsAt: string }) =>
    overlaps(dayStart, dayEnd, new Date(item.startsAt).valueOf(), new Date(item.endsAt).valueOf());
  const shown = appts.filter((a) => visibleAppointment(a) && localDate(a.startsAt) === date);
  const build = (userId: string | null, name: string): MobilePerson => {
    const mine = shifts.filter((s) => s.userId === userId && localDate(s.startsAt) === date);
    const off =
      userId === null ? [] : activeTimeOff(timeOff).filter((t) => t.userId === userId && onDay(t));
    const entries: MobileEntry[] = [
      ...mine.map((s) => ({ kind: 'shift' as const, startsAt: s.startsAt, endsAt: s.endsAt })),
      ...off.map((t) => ({
        kind: t.status === 'approved' ? ('time_off' as const) : ('time_off_pending' as const),
        startsAt: t.startsAt,
        endsAt: t.endsAt,
        allDay: t.allDay,
      })),
      ...shown
        .filter((a) => a.performerUserId === userId)
        .map((a) => ({
          kind: 'appointment' as const,
          startsAt: a.startsAt,
          endsAt: a.endsAt,
          appointment: a,
        })),
    ].toSorted((a, b) => a.startsAt.localeCompare(b.startsAt));
    let state: CellState = mine.length > 0 ? 'worked' : 'off_shift';
    const wholeDay = off.filter((t) => t.allDay || mine.length === 0);
    if (wholeDay.some((t) => t.status === 'approved')) state = 'time_off';
    else if (wholeDay.length > 0) state = 'time_off_pending';
    return { userId, name, state, entries };
  };
  const people = roster.map((p) => build(p.userId, p.displayName));
  const unassigned = shown.some((a) => a.performerUserId === null)
    ? [build(null, unassignedName)]
    : [];
  return [...unassigned, ...people];
}

/** Time off of a person that touches the Vietnam day `date` (approved wins over pending). */
export function dayTimeOff(
  userId: string,
  date: string,
  timeOff: readonly TimeOffItem[],
): 'time_off' | 'time_off_pending' | null {
  const from = vnInstant(date, 0);
  const to = from + DAY_MIN * MINUTE_MS;
  const hits = activeTimeOff(timeOff).filter(
    (t) =>
      t.userId === userId &&
      overlaps(from, to, new Date(t.startsAt).valueOf(), new Date(t.endsAt).valueOf()),
  );
  if (hits.some((t) => t.status === 'approved')) return 'time_off';
  return hits.length > 0 ? 'time_off_pending' : null;
}

export type ColumnBlock<T extends GridAppointment> = {
  rowIndex: number;
  span: number;
  items: T[];
};

/** Appointments of one column as table blocks; overlapping ones share one block (no broken rowSpan). */
export function columnBlocks<T extends GridAppointment>(
  rows: readonly GridRow[],
  appts: readonly T[],
): ColumnBlock<T>[] {
  const first = rows[0]?.startMin ?? 0;
  const blocks: ColumnBlock<T>[] = [];
  for (const a of appts.toSorted((x, y) => x.startsAt.localeCompare(y.startsAt))) {
    const { rowStartMin, span } = placeAppointment(a);
    const rowIndex = Math.max(0, Math.round((rowStartMin - first) / STEP));
    if (rowIndex >= rows.length) continue;
    const length = Math.min(span, rows.length - rowIndex);
    const last = blocks.at(-1);
    if (last && rowIndex < last.rowIndex + last.span) {
      last.items.push(a);
      last.span = Math.max(last.span, rowIndex + length - last.rowIndex);
    } else blocks.push({ rowIndex, span: length, items: [a] });
  }
  return blocks;
}

/** Highest `version` of the person's rows on that date (the PUT version), 0 when there is none. */
export function dayVersion(
  shifts: readonly Pick<ShiftRow, 'userId' | 'workDate' | 'version'>[],
  userId: string,
  workDate: string,
): number {
  return shifts
    .filter((s) => s.userId === userId && s.workDate === workDate)
    .reduce((max, s) => Math.max(max, s.version), 0);
}

export const isMonday = (date: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(date) && mondayOf(date) === date;

export const shiftDateBy = (date: string, days: number): string => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

export const REPEAT_WEEKS_MAX = 12;
export const validRepeatWeeks = (n: number): boolean =>
  Number.isInteger(n) && n >= 1 && n <= REPEAT_WEEKS_MAX;

/**
 * Body of POST copy-week. The API copies the source week forward: "previous" copies the Monday
 * before the displayed week once, "repeat" copies the displayed week `repeatWeeks` times.
 */
export function copyWeekBody(
  mode: 'previous' | 'repeat',
  displayedMonday: string,
  repeatWeeks: number,
  userId: string | null,
): { sourceWeekStart: string; repeatWeeks: number; userId?: string } {
  const base =
    mode === 'previous'
      ? { sourceWeekStart: shiftDateBy(displayedMonday, -7), repeatWeeks: 1 }
      : { sourceWeekStart: displayedMonday, repeatWeeks };
  return userId ? { ...base, userId } : base;
}

/** "08:00–12:00 + 13:00–17:00" */
export const segmentsText = (segments: readonly { startsLocal: string; endsLocal: string }[]) =>
  segments.map((s) => `${s.startsLocal}–${s.endsLocal}`).join(' + ');
