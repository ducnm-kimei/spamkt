// S4-04a; brief §8; US-BKG-04/14: appointment status table as data. Pure: no roles, no
// permissions (those live in the API). Q-37 (a): the edges are exactly brief §8, none of the
// demo's extra edges. Q-43: the system edge proposed -> cancelled, reason `proposal_expired`.
// S28-06: SYSTEM_PAST_DUE_TRANSITIONS is a separate, system-only table for past-due appointments.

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

/** Who created an appointment; same strings and order as the DB check (apps/api db/schema). */
export const APPOINTMENT_SOURCES = ['booking_link', 'staff', 'customer_app', 'walk_in'] as const;

export type AppointmentSource = (typeof APPOINTMENT_SOURCES)[number];

/** Reason code written with the system transition proposed -> cancelled when a proposal lapses. */
export const PROPOSAL_EXPIRED_REASON_CODE = 'proposal_expired';
export const APPOINTMENT_EXPIRED_REASON_CODE = 'appointment_expired';
export const APPOINTMENT_AUTO_NO_SHOW_REASON_CODE = 'appointment_auto_no_show';

/** Owner decision 22/12/2026: edges only the system may take for past-due appointments. */
export const SYSTEM_PAST_DUE_TRANSITIONS = {
  pending: { to: 'cancelled', reasonCode: APPOINTMENT_EXPIRED_REASON_CODE },
  proposed: { to: 'cancelled', reasonCode: PROPOSAL_EXPIRED_REASON_CODE },
  confirmed: { to: 'no_show', reasonCode: APPOINTMENT_AUTO_NO_SHOW_REASON_CODE },
} as const;

export type PastDueStatus = keyof typeof SYSTEM_PAST_DUE_TRANSITIONS;

/** True only for an exact (from, to, reason code) row of the system past-due table. */
export function isSystemPastDueTransition(
  from: string,
  to: string,
  reasonCode: string | undefined,
): boolean {
  if (!Object.hasOwn(SYSTEM_PAST_DUE_TRANSITIONS, from)) return false;
  const row = SYSTEM_PAST_DUE_TRANSITIONS[from as PastDueStatus];
  return row.to === to && row.reasonCode === reasonCode;
}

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
