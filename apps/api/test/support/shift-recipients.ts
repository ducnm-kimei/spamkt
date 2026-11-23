// S5-16b: one hand-written recipient table for the S5 shift / time-off events, shared by the
// realtime matrix and the notification/push matrix. Sources: permissions.md §7.4.5-6 and §7.5.
// The expected result is computed only from the actor's hand-written grants; it never imports
// production scope SQL (shift-scope.ts) or a fan-out implementation.

export type ShiftRecipientChannel = 'realtime' | 'notification' | 'push';
export type ShiftRecipientName =
  | 'shift.changed'
  | 'time_off.changed'
  | 'appointments.pending_changed'
  | 'time_off_requested'
  | 'time_off_decided'
  | 'shift_changed'
  | 'appointments_affected';

export type ShiftRecipientTest =
  | 'view-branch-or-own-listed'
  | 'manage-or-person-register'
  | 'view-and-approve'
  | 'manage-except-requester'
  | 'person-except-decider'
  | 'listed-person-with-view';

export type ShiftGrantKey =
  'shift.view' | 'shift.manage' | 'shift.register' | 'appointment.view' | 'appointment.approve';
export type ShiftGrantScope = 'all' | 'branch' | 'own';

export interface ShiftActor {
  /** Test name of the person; subjects name people by this key. */
  readonly key: string;
  readonly tenant?: 'main' | 'foreign';
  /** Branch keys ('q1', 'q3') of the actor's role assignment. */
  readonly branches: readonly string[];
  /** The actor's current grants, written by hand. */
  readonly grants: Partial<Record<ShiftGrantKey, ShiftGrantScope>>;
}

export interface ShiftSubject {
  readonly tenant: 'main' | 'foreign';
  readonly branchId: string;
  /** People whose shifts changed (shift.changed / shift_changed). */
  readonly peopleKeys?: readonly string[];
  /** The person a time-off request is for. */
  readonly personKey?: string;
  /** Who filed the request (requested_by). */
  readonly requesterKey?: string;
  /** Who approved or rejected it. */
  readonly deciderKey?: string | null;
  /** Who changed the shifts. */
  readonly changerKey?: string | null;
}

export interface ShiftRecipientRule {
  readonly channel: ShiftRecipientChannel;
  readonly name: ShiftRecipientName;
  readonly test: ShiftRecipientTest;
  readonly source: string;
}

/** The grant applies to the branch: scope `all`, or the actor's assignment covers the branch. */
function reaches(actor: ShiftActor, key: ShiftGrantKey, branchId: string): boolean {
  const scope = actor.grants[key];
  if (scope === undefined) return false;
  return scope === 'all' || actor.branches.includes(branchId);
}

export function shiftRecipientMatches(
  rule: ShiftRecipientRule,
  actor: ShiftActor,
  subject: ShiftSubject,
): boolean {
  if ((actor.tenant ?? 'main') !== subject.tenant) return false;
  const at = subject.branchId;
  switch (rule.test) {
    case 'view-branch-or-own-listed': {
      if (!reaches(actor, 'shift.view', at)) return false;
      return actor.grants['shift.view'] === 'own'
        ? (subject.peopleKeys ?? []).includes(actor.key)
        : true;
    }
    case 'manage-or-person-register':
      return (
        reaches(actor, 'shift.manage', at) ||
        (subject.personKey === actor.key && reaches(actor, 'shift.register', at))
      );
    case 'view-and-approve':
      return reaches(actor, 'appointment.view', at) && reaches(actor, 'appointment.approve', at);
    case 'manage-except-requester':
      return reaches(actor, 'shift.manage', at) && subject.requesterKey !== actor.key;
    case 'person-except-decider':
      return (
        subject.personKey === actor.key &&
        subject.deciderKey !== actor.key &&
        (reaches(actor, 'shift.register', at) || reaches(actor, 'shift.manage', at))
      );
    case 'listed-person-with-view':
      return (
        (subject.peopleKeys ?? []).includes(actor.key) &&
        subject.changerKey !== actor.key &&
        reaches(actor, 'shift.view', at)
      );
  }
}

const S = 'permissions.md §7.4.5-6, §7.5';
export const SHIFT_RECIPIENT_RULES = [
  { channel: 'realtime', name: 'shift.changed', test: 'view-branch-or-own-listed', source: S },
  { channel: 'realtime', name: 'time_off.changed', test: 'manage-or-person-register', source: S },
  {
    channel: 'realtime',
    name: 'appointments.pending_changed',
    test: 'view-and-approve',
    source: `${S}; S4 appointment model`,
  },
  {
    channel: 'notification',
    name: 'time_off_requested',
    test: 'manage-except-requester',
    source: S,
  },
  { channel: 'notification', name: 'time_off_decided', test: 'person-except-decider', source: S },
  { channel: 'notification', name: 'shift_changed', test: 'listed-person-with-view', source: S },
  { channel: 'notification', name: 'appointments_affected', test: 'view-and-approve', source: S },
  { channel: 'push', name: 'time_off_requested', test: 'manage-except-requester', source: S },
  { channel: 'push', name: 'time_off_decided', test: 'person-except-decider', source: S },
  { channel: 'push', name: 'shift_changed', test: 'listed-person-with-view', source: S },
  { channel: 'push', name: 'appointments_affected', test: 'view-and-approve', source: S },
] as const satisfies readonly ShiftRecipientRule[];
