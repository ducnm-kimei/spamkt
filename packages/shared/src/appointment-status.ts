// S4-04a; brief §8; US-BKG-04/14: appointment status table as data. Pure: no roles, no
// permissions (those live in the API). Q-37 (a): the edges are exactly brief §8, none of the
// demo's extra edges. Q-43: the system edge proposed -> cancelled, reason `proposal_expired`.

/** The nine status codes; same strings and order as the API schema (apps/api db/schema). */
export const APPOINTMENT_STATUSES = [
  'pending',
  'proposed',
  'confirmed',
  'rejected',
  'checked_in',
  'in_progress',
  'completed',
  'cancelled',
  'no_show',
] as const;

export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];

/** Reason code written with the system transition proposed -> cancelled when a proposal lapses. */
export const PROPOSAL_EXPIRED_REASON_CODE = 'proposal_expired';

/** Allowed next statuses; a missing key is a compile error. Terminal statuses have no edge. */
export const APPOINTMENT_TRANSITIONS: Readonly<
  Record<AppointmentStatus, readonly AppointmentStatus[]>
> = {
  pending: ['confirmed', 'proposed', 'rejected'],
  proposed: ['confirmed', 'cancelled'],
  confirmed: ['checked_in', 'cancelled', 'no_show'],
  rejected: [],
  checked_in: ['in_progress'],
  in_progress: ['completed'],
  completed: [],
  cancelled: [],
  no_show: [],
};

function isAppointmentStatus(value: string): value is AppointmentStatus {
  return (APPOINTMENT_STATUSES as readonly string[]).includes(value);
}

/** Next statuses from `from`, in table order; empty for terminal or unknown codes. */
export function nextStatuses(from: string): readonly AppointmentStatus[] {
  return isAppointmentStatus(from) ? APPOINTMENT_TRANSITIONS[from] : [];
}

/** True only for an edge in the table; unknown codes give false and never throw. */
export function canTransition(from: string, to: string): boolean {
  return (nextStatuses(from) as readonly string[]).includes(to);
}

export function isTerminalStatus(status: string): boolean {
  return isAppointmentStatus(status) && APPOINTMENT_TRANSITIONS[status].length === 0;
}

/** Statuses that hold a slot (brief §9); `proposed` does not. */
export const OCCUPYING_STATUSES = [
  'pending',
  'confirmed',
  'checked_in',
  'in_progress',
] as const satisfies readonly AppointmentStatus[];

export function isOccupyingStatus(status: string): boolean {
  return (OCCUPYING_STATUSES as readonly string[]).includes(status);
}
