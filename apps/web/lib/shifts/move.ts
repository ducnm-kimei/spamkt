import { can, type Me } from '@/lib/auth/use-me';
import {
  STEP,
  cellState,
  visibleAppointment,
  type GridAppointment,
  type ShiftSegment,
  type TimeOffItem,
} from './grid';

const MINUTE_MS = 60_000;

/** Statuses the API still lets a user move (others answer 409 INVALID_STATE). */
const MOVABLE_STATUSES: ReadonlySet<string> = new Set(['pending', 'confirmed']);

export type MoveTarget = { userId: string; date: string; startMin: number };
export type MoveRefusal = 'off_shift' | 'time_off' | 'overlap' | 'noop';
export type MoveCheck = { ok: true } | { ok: false; reason: MoveRefusal };
export type MovableAppointment = GridAppointment & { version: number };

/** Display gate only: the server decides. */
export const canMove = (
  me: Pick<Me, 'permissions'>,
  appt: Pick<GridAppointment, 'status'>,
): boolean => can(me, 'appointment.approve') && MOVABLE_STATUSES.has(appt.status);

const vnInstantMs = (date: string, minutes: number): number =>
  new Date(`${date}T00:00:00.000+07:00`).valueOf() + minutes * MINUTE_MS;

const lengthMs = (appt: Pick<GridAppointment, 'startsAt' | 'endsAt'>): number =>
  new Date(appt.endsAt).valueOf() - new Date(appt.startsAt).valueOf();

/** The new start instant of a drop onto (person, date, minute of the Vietnam day). */
export function moveTarget(drop: MoveTarget): { userId: string; startsAt: string } {
  return {
    userId: drop.userId,
    startsAt: new Date(vnInstantMs(drop.date, drop.startMin)).toISOString(),
  };
}

export function checkMove(
  appt: GridAppointment,
  target: MoveTarget,
  context: {
    shifts: readonly ShiftSegment[];
    timeOff: readonly TimeOffItem[];
    appts: readonly GridAppointment[];
  },
): MoveCheck {
  const from = vnInstantMs(target.date, target.startMin);
  const to = from + lengthMs(appt);
  if (appt.performerUserId === target.userId && new Date(appt.startsAt).valueOf() === from)
    return { ok: false, reason: 'noop' };
  // Every 30-minute row the appointment would cover must be a worked cell.
  const firstRow = Math.floor(target.startMin / STEP) * STEP;
  const lastMs = to - vnInstantMs(target.date, 0);
  for (let row = firstRow; row * MINUTE_MS < lastMs; row += STEP) {
    const state = cellState(
      { userId: target.userId, date: target.date, rowStartMin: row },
      context.shifts,
      context.timeOff,
    );
    if (state === 'time_off') return { ok: false, reason: 'time_off' };
    if (state === 'off_shift') return { ok: false, reason: 'off_shift' };
  }
  const clash = context.appts.some(
    (other) =>
      other.id !== appt.id &&
      other.performerUserId === target.userId &&
      visibleAppointment(other) &&
      from < new Date(other.endsAt).valueOf() &&
      new Date(other.startsAt).valueOf() < to,
  );
  return clash ? { ok: false, reason: 'overlap' } : { ok: true };
}

/** Body of PATCH /appointments/{id}: the server recomputes the end from the service length. */
export function movePatch(
  appt: Pick<MovableAppointment, 'version'>,
  target: MoveTarget,
): { version: number; startsAt: string; performerUserId: string } {
  const { userId, startsAt } = moveTarget(target);
  return { version: appt.version, startsAt, performerUserId: userId };
}
