// S4-16c: one hand-authored appointment recipient table shared by the realtime/notification and
// push matrices. The expected result uses appointment-access.ts and documented recipient rules;
// it never imports production scope SQL or a fan-out implementation.
import {
  appointmentReach,
  transitionAllowed,
  type AppointmentActor,
  type BuiltAppointment,
} from './appointment-access.js';

export type AppointmentRecipientChannel = 'realtime' | 'notification' | 'push';
export type AppointmentRecipientName =
  | 'appointment.changed'
  | 'appointments.pending_changed'
  | 'appointment_pending'
  | 'appointment_pending_overdue'
  | 'appointment_proposal_failed'
  | 'appointment_assigned';

export type AppointmentRecipientTest =
  | 'appointment-view'
  | 'pending-count-view-and-approve'
  | 'appointment-view-and-approve'
  | 'assigned-performer-with-view';

export interface AppointmentRecipientRule {
  readonly channel: AppointmentRecipientChannel;
  readonly name: AppointmentRecipientName;
  readonly test: AppointmentRecipientTest;
  readonly source: string;
}

const APPROVAL_COUNT_STATUSES = new Set([
  'pending',
  'proposed',
  'confirmed',
  'rejected',
  'cancelled',
]);

/** The independent access model is the only permission evaluator used by these expectations. */
export function appointmentRecipientMatches(
  rule: AppointmentRecipientRule,
  actor: AppointmentActor,
  appointment: BuiltAppointment,
): boolean {
  switch (rule.test) {
    case 'appointment-view':
      return appointmentReach(actor, appointment) === 'ok';
    case 'pending-count-view-and-approve':
      return (
        APPROVAL_COUNT_STATUSES.has(appointment.status) &&
        appointmentReach(actor, appointment) === 'ok' &&
        transitionAllowed(actor, 'confirm', appointment) === 'ok'
      );
    case 'appointment-view-and-approve':
      return (
        appointmentReach(actor, appointment) === 'ok' &&
        transitionAllowed(actor, 'confirm', appointment) === 'ok'
      );
    case 'assigned-performer-with-view':
      return (
        appointment.performerKey !== null &&
        (appointment.performerKey === actor.key || appointment.performerKey === actor.userId) &&
        appointmentReach(actor, appointment) === 'ok'
      );
  }
}

/** Sources are the appointment access model plus permissions.md §7.2 item 6 and §8 last line. */
export const APPOINTMENT_RECIPIENT_RULES = [
  {
    channel: 'realtime',
    name: 'appointment.changed',
    test: 'appointment-view',
    source: 'appointment-access.ts; permissions.md §7.2 item 6, §7.3, §8 last line',
  },
  {
    channel: 'realtime',
    name: 'appointments.pending_changed',
    test: 'pending-count-view-and-approve',
    source: 'appointment-access.ts; permissions.md §7.2 items 1, 6, §7.3, §8 last line',
  },
  {
    channel: 'notification',
    name: 'appointment_pending',
    test: 'appointment-view-and-approve',
    source: 'appointment-access.ts; permissions.md §7.2 item 6, §7.3',
  },
  {
    channel: 'notification',
    name: 'appointment_pending_overdue',
    test: 'appointment-view-and-approve',
    source: 'appointment-access.ts; permissions.md §7.2 item 6, §7.3',
  },
  {
    channel: 'notification',
    name: 'appointment_proposal_failed',
    test: 'appointment-view-and-approve',
    source: 'appointment-access.ts; permissions.md §7.2 item 6, §7.3',
  },
  {
    channel: 'notification',
    name: 'appointment_assigned',
    test: 'assigned-performer-with-view',
    source: 'appointment-access.ts; permissions.md §7.2 item 6, §7.3',
  },
  {
    channel: 'push',
    name: 'appointment_pending',
    test: 'appointment-view-and-approve',
    source: 'appointment-access.ts; permissions.md §7.2 item 6, §7.3',
  },
  {
    channel: 'push',
    name: 'appointment_pending_overdue',
    test: 'appointment-view-and-approve',
    source: 'appointment-access.ts; permissions.md §7.2 item 6, §7.3',
  },
  {
    channel: 'push',
    name: 'appointment_proposal_failed',
    test: 'appointment-view-and-approve',
    source: 'appointment-access.ts; permissions.md §7.2 item 6, §7.3',
  },
  {
    channel: 'push',
    name: 'appointment_assigned',
    test: 'assigned-performer-with-view',
    source: 'appointment-access.ts; permissions.md §7.2 item 6, §7.3',
  },
] as const satisfies readonly AppointmentRecipientRule[];
