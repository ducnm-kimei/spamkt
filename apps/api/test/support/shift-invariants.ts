// Pure oracle for the shift-aware booking races (S5-16c). Independent of the availability engine.
export const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'confirmed',
  'proposed',
  'checked_in',
  'in_progress',
  'hold', // a live appointment hold is mapped to this pseudo status by the caller
]);

export type Booked = {
  id: string;
  performerId: string | null;
  startsAt: Date;
  blockedUntil: Date;
  status: string;
};
export type Window = { userId: string; startsAt: Date; endsAt: Date };

/** Pairs of live bookings of one performer that overlap, cleanup minutes included. */
export function overlapPairs(rows: readonly Booked[]): [string, string][] {
  const live = rows
    .filter((r) => ACTIVE_STATUSES.has(r.status) && r.performerId !== null)
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime() || a.id.localeCompare(b.id));
  const pairs: [string, string][] = [];
  for (const [i, a] of live.entries())
    for (const b of live.slice(i + 1))
      if (
        a.performerId === b.performerId &&
        a.startsAt < b.blockedUntil &&
        b.startsAt < a.blockedUntil
      )
        pairs.push([a.id, b.id]);
  return pairs;
}

/** True unless one shift of the performer covers the whole block and no approved leave touches it. */
export function outsideShift(
  appointment: Pick<Booked, 'performerId' | 'startsAt' | 'blockedUntil'>,
  shifts: readonly Window[],
  timeOff: readonly Window[],
): boolean {
  const mine = (w: Window) => w.userId === appointment.performerId;
  const covered = shifts.some(
    (s) => mine(s) && s.startsAt <= appointment.startsAt && s.endsAt >= appointment.blockedUntil,
  );
  const onLeave = timeOff.some(
    (t) => mine(t) && t.startsAt < appointment.blockedUntil && t.endsAt > appointment.startsAt,
  );
  return !covered || onLeave;
}

export function finalInvariant(
  rows: readonly Booked[],
  shifts: readonly Window[],
  timeOff: readonly Window[],
): { overlaps: [string, string][]; outside: string[] } {
  return {
    overlaps: overlapPairs(rows),
    outside: rows
      .filter((r) => ACTIVE_STATUSES.has(r.status) && outsideShift(r, shifts, timeOff))
      .map((r) => r.id)
      .sort(),
  };
}
