// S30-03a: who and which room is free at the current minute, for a walk-in. Pure: the clock is
// `input.now`. The rules are those of evaluateSlot, so this answer and the walk-in write agree.
import { evaluateSlot, type AvailabilityInput } from './booking-availability.ts';
import { utcMsToLocal } from './booking-time.ts';

const MINUTE_MS = 60_000;

export const WALK_IN_REFUSALS = [
  'PERFORMER_NOT_QUALIFIED',
  'OUTSIDE_OPENING_HOURS',
  'PERFORMER_OFF_SHIFT',
  'SLOT_TAKEN',
] as const;
export type WalkInRefusal = (typeof WALK_IN_REFUSALS)[number];

export interface NowAvailability {
  startsAt: number;
  /** Why the default choice (any performer, any room) is refused now; null when it is possible. */
  refusal: WalkInRefusal | null;
  performers: { userId: string; free: boolean; overlappable: boolean }[];
  freeResourceIds: string[];
}

/** Why a start that evaluateSlot refused is refused: retried without bookings, then without shifts. */
export function immediateRefusal(
  input: AvailabilityInput,
  startsAt: number,
): 'OUTSIDE_OPENING_HOURS' | 'PERFORMER_OFF_SHIFT' | 'SLOT_TAKEN' {
  const empty = { ...input, appointments: [], holds: [] };
  if (!evaluateSlot({ ...empty, useShifts: false }, startsAt)) return 'OUTSIDE_OPENING_HOURS';
  if (!evaluateSlot(empty, startsAt)) return 'PERFORMER_OFF_SHIFT';
  return 'SLOT_TAKEN';
}

/** Rooms alone: a probe performer who is always present, so a busy performer hides no free room. */
function freeRoomsAt(input: AvailabilityInput, startsAt: number): string[] {
  if (input.service.resourceKind === null) return [];
  const { performerPresence: _ignored, ...rest } = input;
  void _ignored;
  const slot = evaluateSlot(
    {
      ...rest,
      useShifts: false,
      preferredPerformerId: null,
      performers: [{ userId: 'probe', isDoctor: true }],
    },
    startsAt,
  );
  return slot?.freeResourceIds ?? [];
}

/** The state at the minute of `input.now`; null when `input.date` is not that minute's local date. */
export function evaluateNow(input: AvailabilityInput): NowAvailability | null {
  const startsAt = Math.floor(input.now / MINUTE_MS) * MINUTE_MS;
  if (utcMsToLocal(startsAt, input.timeZone).date !== input.date) return null;
  const base = { ...input, minLeadMinutes: 0, now: startsAt };

  let refusal: WalkInRefusal | null = null;
  if (input.performers.length === 0) refusal = 'PERFORMER_NOT_QUALIFIED';
  else if (evaluateSlot(base, startsAt) === null) refusal = immediateRefusal(base, startsAt);

  const performers = input.performers.map(({ userId }) => {
    const own = {
      ...base,
      resources: [],
      service: { ...base.service, resourceKind: null },
      preferredPerformerId: userId,
    };
    const free = evaluateSlot(own, startsAt) !== null;
    const overlappable = !free && evaluateSlot({ ...own, ignoreOverlap: true }, startsAt) !== null;
    return { userId, free, overlappable };
  });
  return { startsAt, refusal, performers, freeResourceIds: freeRoomsAt(base, startsAt) };
}
