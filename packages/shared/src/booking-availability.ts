// S4-04b; brief §9, US-BKG-04, erd §14 "Mô hình chiếm chỗ": pure slot availability. Every instant
// is epoch ms UTC and every input is a parameter (no clock), so API and web share one source.
import { isOccupyingStatus } from './appointment-status.ts';
import { localDateTimeToUtcMs, localDayUtcRange, parseHm, utcMsToLocal } from './booking-time.ts';
import { buildShiftPresence, intersectIntervals } from './shift-availability.ts';
import type { ShiftSegment, TimeOffWindow, WeeklyScheduleSegment } from './shift-availability.ts';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** S18-02a: tenant policy for staff-created appointments that overlap existing ones. */
export const OVERLAP_POLICIES = ['block', 'staff_override'] as const;
export type OverlapPolicy = (typeof OVERLAP_POLICIES)[number];
export const OVERLAP_OVERRIDE_REASON_CODES = [
  'customer_request',
  'parallel_service',
  'staff_arrangement',
  'other',
] as const;
export type OverlapOverrideReasonCode = (typeof OVERLAP_OVERRIDE_REASON_CODES)[number];

/** S18-03a, Q-85 (a): tenant rule for which start minutes staff may pick. Missing/unknown = `step`. */
export const START_MODES = ['step', 'exact'] as const;
export type StartMode = (typeof START_MODES)[number];
/** Error code of the server gate that rejects an off-step start in `step` mode (S18-03b). */
export const START_NOT_ON_STEP = 'START_NOT_ON_STEP';

export interface OpeningHoursRow {
  /** ISO weekday, 1 = Monday ... 7 = Sunday. */
  weekday: number;
  opensAt: string;
  closesAt: string;
}
export interface TimeInterval {
  startMs: number;
  endMs: number;
}
export interface AvailabilityAppointment {
  id: string;
  status: string;
  performerUserId: string | null;
  resourceId: string | null;
  startsAt: number;
  blockedUntil: number;
}
export interface AvailabilityHold {
  performerUserId: string;
  resourceId: string | null;
  startsAt: number;
  blockedUntil: number;
  expiresAt: number;
  releasedAt: number | null;
}
export interface AvailabilityInput {
  date: string;
  timeZone?: string;
  now: number;
  openingHours: readonly OpeningHoursRow[];
  closureDates: readonly string[];
  minLeadMinutes: number;
  maxAdvanceDays: number;
  slotStepMinutes: number;
  service: {
    durationMinutes: number;
    cleanupMinutes: number;
    requiresDoctor: boolean;
    resourceKind: string | null;
  };
  resources: readonly { id: string; kind: string; capacity: number }[];
  performers: readonly { userId: string; isDoctor: boolean }[];
  preferredPerformerId?: string | null;
  performerPresence?: Readonly<Record<string, readonly TimeInterval[]>>;
  useShifts?: boolean;
  branchId?: string;
  shifts?: readonly ShiftSegment[];
  timeOff?: readonly TimeOffWindow[];
  weeklySchedule?: readonly WeeklyScheduleSegment[];
  appointments: readonly AvailabilityAppointment[];
  holds: readonly AvailabilityHold[];
  excludeAppointmentId?: string;
  /** Staff-only: appointments no longer occupy performers/resources; active holds still do. */
  ignoreOverlap?: boolean;
}
export interface Slot {
  startsAt: number;
  endsAt: number;
  blockedUntil: number;
  freePerformerIds: string[];
  suggestedPerformerId: string;
  freeResourceIds: string[];
  suggestedResourceId: string | null;
}

interface Frame {
  performerUserId: string | null;
  resourceId: string | null;
  startsAt: number;
  blockedUntil: number;
}

/** A hold blocks until `expiresAt` (exclusive) unless released. */
export function isHoldActive(
  hold: Pick<AvailabilityHold, 'releasedAt' | 'expiresAt'>,
  now: number,
): boolean {
  return hold.releasedAt == null && hold.expiresAt > now;
}

const overlaps = (a: Frame, startsAt: number, until: number): boolean =>
  a.startsAt < until && a.blockedUntil > startsAt;
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const within = (ivs: readonly TimeInterval[], from: number, until: number): boolean =>
  ivs.some((iv) => iv.startMs <= from && until <= iv.endMs);

function validate(input: AvailabilityInput): void {
  const { slotStepMinutes: step, service: s } = input;
  if (!Number.isFinite(step) || step <= 0) throw new RangeError(`invalid slot step: ${step}`);
  if (!Number.isFinite(s.durationMinutes) || s.durationMinutes <= 0) {
    throw new RangeError(`invalid duration: ${s.durationMinutes}`);
  }
  if (!Number.isFinite(s.cleanupMinutes) || s.cleanupMinutes < 0) {
    throw new RangeError(`invalid cleanup: ${s.cleanupMinutes}`);
  }
  for (const h of input.openingHours) {
    parseHm(h.opensAt);
    parseHm(h.closesAt);
  }
}

function openingIntervals(input: AvailabilityInput, zone: string): TimeInterval[] {
  if (input.closureDates.includes(input.date)) return [];
  const weekday = utcMsToLocal(localDateTimeToUtcMs(input.date, 0, zone), zone).isoWeekday;
  return input.openingHours
    .filter((h) => h.weekday === weekday)
    .map((h) => ({
      startMs: localDateTimeToUtcMs(input.date, parseHm(h.opensAt), zone),
      endMs: localDateTimeToUtcMs(input.date, parseHm(h.closesAt), zone),
    }));
}

function occupyingFrames(input: AvailabilityInput): Frame[] {
  const fromHolds = input.holds.filter((h) => isHoldActive(h, input.now));
  if (input.ignoreOverlap === true) return fromHolds;
  const fromAppointments = input.appointments.filter(
    (a) => isOccupyingStatus(a.status) && a.id !== input.excludeAppointmentId,
  );
  return [...fromAppointments, ...fromHolds];
}

/** Ids of occupying appointments that a staff override of `target` would overlap (max 200). */
export function overlapConflictIds(
  input: AvailabilityInput,
  target: {
    startsAt: number;
    blockedUntil: number;
    performerUserId: string | null;
    resourceId: string | null;
  },
): string[] {
  const overlapping = input.appointments.filter(
    (a) =>
      isOccupyingStatus(a.status) &&
      a.id !== input.excludeAppointmentId &&
      overlaps(a, target.startsAt, target.blockedUntil),
  );
  const ids = new Set<string>();
  if (target.performerUserId !== null) {
    for (const a of overlapping) if (a.performerUserId === target.performerUserId) ids.add(a.id);
  }
  const resource = input.resources.find((r) => r.id === target.resourceId);
  if (resource !== undefined) {
    const onResource = overlapping.filter((a) => a.resourceId === resource.id);
    const holdCount = input.holds.filter(
      (h) =>
        h.resourceId === resource.id &&
        isHoldActive(h, input.now) &&
        overlaps(h, target.startsAt, target.blockedUntil),
    ).length;
    if (onResource.length + holdCount >= resource.capacity) {
      for (const a of onResource) ids.add(a.id);
    }
  }
  return [...ids].sort(byText).slice(0, 200);
}

function effectivePresence(
  input: AvailabilityInput,
): Readonly<Record<string, readonly TimeInterval[]>> | undefined {
  if (input.useShifts !== true) return input.performerPresence;
  if (input.branchId === undefined) throw new RangeError('branchId required with useShifts');
  const shiftPresence = buildShiftPresence({
    branchId: input.branchId,
    shifts: input.shifts ?? [],
    timeOff: input.timeOff ?? [],
    weekly: input.weeklySchedule ?? [],
    dates: [input.date],
    timeZone: input.timeZone ?? 'Asia/Ho_Chi_Minh',
  });
  const presence: Record<string, TimeInterval[]> = {};
  for (const performer of input.performers) {
    const intervals = shiftPresence[performer.userId] ?? [];
    const callerIntervals = input.performerPresence?.[performer.userId];
    presence[performer.userId] = callerIntervals
      ? intersectIntervals(intervals, callerIntervals)
      : intervals;
  }
  return presence;
}

/** Whether a pinned performer covers the complete occupied frame under shift-aware settings. */
export function isPerformerOnShift(
  input: AvailabilityInput,
  userId: string,
  startsAt: number,
  blockedUntil: number,
): boolean {
  if (input.useShifts !== true) return true;
  const intervals = effectivePresence(input)?.[userId];
  return intervals !== undefined && within(intervals, startsAt, blockedUntil);
}

function buildSlot(
  input: AvailabilityInput,
  frames: readonly Frame[],
  opening: readonly TimeInterval[],
  presence: Readonly<Record<string, readonly TimeInterval[]>> | undefined,
  startsAt: number,
): Slot | null {
  const { service } = input;
  const endsAt = startsAt + service.durationMinutes * MINUTE_MS;
  const blockedUntil = endsAt + service.cleanupMinutes * MINUTE_MS;
  if (
    startsAt < input.now + input.minLeadMinutes * MINUTE_MS ||
    startsAt > input.now + input.maxAdvanceDays * DAY_MS ||
    !within(opening, startsAt, blockedUntil)
  ) {
    return null;
  }
  let freeResourceIds: string[] = [];
  if (service.resourceKind !== null) {
    freeResourceIds = input.resources
      .filter((r) => r.kind === service.resourceKind)
      .filter(
        (r) =>
          frames.filter((f) => f.resourceId === r.id && overlaps(f, startsAt, blockedUntil))
            .length < r.capacity,
      )
      .map((r) => r.id)
      .sort(byText);
    if (freeResourceIds.length === 0) return null;
  }
  const preferred = input.preferredPerformerId ?? null;
  const freePerformerIds = input.performers
    .filter(
      (p) =>
        (!service.requiresDoctor || p.isDoctor) && (preferred === null || p.userId === preferred),
    )
    .filter((p) => within(presence?.[p.userId] ?? opening, startsAt, blockedUntil))
    .filter(
      (p) =>
        !frames.some((f) => f.performerUserId === p.userId && overlaps(f, startsAt, blockedUntil)),
    )
    .map((p) => p.userId)
    .sort(byText);
  if (freePerformerIds.length === 0) return null;
  return {
    startsAt,
    endsAt,
    blockedUntil,
    freePerformerIds,
    suggestedPerformerId: freePerformerIds[0]!,
    freeResourceIds,
    suggestedResourceId: freeResourceIds[0] ?? null,
  };
}

/** All valid slots of `input.date` on the start grid (multiples of the step from local midnight). */
export function computeAvailableSlots(input: AvailabilityInput): Slot[] {
  validate(input);
  const zone = input.timeZone ?? 'Asia/Ho_Chi_Minh';
  const opening = openingIntervals(input, zone);
  const frames = occupyingFrames(input);
  const presence = effectivePresence(input);
  const slots: Slot[] = [];
  for (let m = 0; m < 1440; m += input.slotStepMinutes) {
    const slot = buildSlot(
      input,
      frames,
      opening,
      presence,
      localDateTimeToUtcMs(input.date, m, zone),
    );
    if (slot) slots.push(slot);
  }
  return slots.sort((a, b) => a.startsAt - b.startsAt);
}

/** Same rules for a single start (no grid check); for rechecks under lock. */
export function evaluateSlot(input: AvailabilityInput, startsAt: number): Slot | null {
  validate(input);
  const zone = input.timeZone ?? 'Asia/Ho_Chi_Minh';
  return buildSlot(
    input,
    occupyingFrames(input),
    openingIntervals(input, zone),
    effectivePresence(input),
    startsAt,
  );
}

/** Q-85 (a): may `startsAt` (epoch ms) start an appointment? Other rules stay in evaluateSlot. */
export function isStartAllowed(
  startMode: StartMode,
  slotStepMinutes: number,
  startsAt: number,
  timeZone = 'Asia/Ho_Chi_Minh',
): boolean {
  if (!Number.isFinite(startsAt)) throw new RangeError(`invalid start: ${startsAt}`);
  if (!Number.isInteger(startsAt / MINUTE_MS)) return false; // seconds/ms: refused in both modes
  if (startMode === 'exact') return true;
  if (!Number.isInteger(slotStepMinutes) || slotStepMinutes <= 0)
    throw new RangeError(`invalid slot step: ${slotStepMinutes}`);
  return utcMsToLocal(startsAt, timeZone).minutes % slotStepMinutes === 0;
}

export const NO_SLOT_REASONS = [
  'date_out_of_range',
  'no_opening_hours',
  'branch_closed',
  'service_exceeds_hours',
  'no_resource',
  'no_doctor',
  'no_performer',
  'no_shift',
  'fully_booked',
] as const;
export type NoSlotReason = (typeof NO_SLOT_REASONS)[number];

/** Staff screens only: the public API must never return this code (B5). `null` when slots exist. */
export function explainNoSlots(input: AvailabilityInput): NoSlotReason | null {
  if (computeAvailableSlots(input).length > 0) return null;
  const zone = input.timeZone ?? 'Asia/Ho_Chi_Minh';
  const earliest = input.now + input.minLeadMinutes * MINUTE_MS;
  const latest = input.now + input.maxAdvanceDays * DAY_MS;
  const [dayStart, dayEnd] = localDayUtcRange(input.date, zone);
  if (dayEnd <= earliest || dayStart > latest) return 'date_out_of_range';
  if (input.openingHours.length === 0) return 'no_opening_hours';
  const opening = openingIntervals(input, zone);
  if (opening.length === 0) return 'branch_closed';

  const { service } = input;
  const frame = (service.durationMinutes + service.cleanupMinutes) * MINUTE_MS;
  const fitting: number[] = [];
  for (let m = 0; m < 1440; m += input.slotStepMinutes) {
    const startsAt = localDateTimeToUtcMs(input.date, m, zone);
    if (within(opening, startsAt, startsAt + frame)) fitting.push(startsAt);
  }
  if (fitting.length === 0) return 'service_exceeds_hours';
  const inWindow = fitting.filter((s) => s >= earliest && s <= latest);
  if (inWindow.length === 0) return 'date_out_of_range';

  if (
    service.resourceKind !== null &&
    !input.resources.some((r) => r.kind === service.resourceKind)
  ) {
    return 'no_resource';
  }
  const preferred = input.preferredPerformerId ?? null;
  const eligible = input.performers.filter(
    (p) =>
      (!service.requiresDoctor || p.isDoctor) && (preferred === null || p.userId === preferred),
  );
  if (eligible.length === 0) {
    return service.requiresDoctor && !input.performers.some((p) => p.isDoctor)
      ? 'no_doctor'
      : 'no_performer';
  }
  if (input.useShifts === true) {
    const presence = effectivePresence(input);
    const onShift = eligible.some((p) =>
      inWindow.some((s) => within(presence?.[p.userId] ?? [], s, s + frame)),
    );
    if (!onShift) return 'no_shift';
  }
  return 'fully_booked';
}
