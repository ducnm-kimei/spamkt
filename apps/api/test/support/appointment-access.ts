import type { AppointmentStatus } from '@spamkt/shared';

// S4-16a: an independent expectation model written from docs/plan/permissions.md §1, §2, §5,
// §7.2 items 1 and 4, and §8. It is pure and does not import the API scope or transition policy.
// Inputs describe what the fixture built; the model never reads permissions or appointments back.

export type AppointmentActorKey =
  | 'owner'
  | 'managerQ1'
  | 'managerQ3'
  | 'doctor'
  | 'sale'
  | 'technician'
  | 'viewOnly'
  | 'settingsOnly'
  | 'createOnly';

export type AppointmentBranch = 'q1' | 'q3';
export type AppointmentTenant = 'main' | 'foreign';
export type AppointmentScope = 'all' | 'branch' | 'assigned' | 'own';
export type AppointmentPermission =
  'appointment.approve' | 'appointment.create' | 'appointment.view' | 'booking.settings';
export type AppointmentGrants = Readonly<Partial<Record<AppointmentPermission, AppointmentScope>>>;

export interface BuiltAppointment {
  readonly id: string;
  readonly branchId: AppointmentBranch;
  readonly status: AppointmentStatus;
  readonly customerKey: string;
  readonly performerKey: string | null;
  readonly tenant: AppointmentTenant;
}

export interface AppointmentActor {
  readonly key: AppointmentActorKey;
  readonly branches: readonly AppointmentBranch[];
  readonly assignedCustomerKeys: readonly string[];
  readonly tenant?: AppointmentTenant;
  /** When supplied, this replaces the role's documented grants (useful for revocation cases). */
  readonly grants?: AppointmentGrants;
  /** The fixture's user id; performerKey can use either this id or the stable actor key. */
  readonly userId?: string;
}

/** permissions.md §2, kept literal so changes to runtime templates cannot change expectations. */
export const APPOINTMENT_ROLE_GRANTS: Readonly<Record<AppointmentActorKey, AppointmentGrants>> = {
  owner: {
    'appointment.approve': 'all',
    'appointment.create': 'all',
    'appointment.view': 'all',
    'booking.settings': 'all',
  },
  managerQ1: {
    'appointment.approve': 'branch',
    'appointment.create': 'branch',
    'appointment.view': 'branch',
    'booking.settings': 'branch',
  },
  managerQ3: {
    'appointment.approve': 'branch',
    'appointment.create': 'branch',
    'appointment.view': 'branch',
    'booking.settings': 'branch',
  },
  doctor: { 'appointment.view': 'own' },
  sale: { 'appointment.create': 'assigned', 'appointment.view': 'assigned' },
  technician: { 'appointment.view': 'own' },
  viewOnly: { 'appointment.view': 'branch' },
  settingsOnly: { 'booking.settings': 'branch' },
  createOnly: { 'appointment.create': 'branch' },
};

export type AppointmentAccess = 'ok' | 'forbidden' | 'notfound';
export type AppointmentTransition =
  'confirm' | 'propose' | 'reject' | 'check-in' | 'no-show' | 'cancel' | 'start' | 'complete';

const grantsOf = (actor: AppointmentActor): AppointmentGrants =>
  actor.grants ?? APPOINTMENT_ROLE_GRANTS[actor.key];

const isPerformer = (actor: AppointmentActor, appointment: BuiltAppointment): boolean =>
  appointment.performerKey !== null &&
  (appointment.performerKey === actor.key || appointment.performerKey === actor.userId);

function reaches(
  actor: AppointmentActor,
  appointment: BuiltAppointment,
  scope: AppointmentScope,
): boolean {
  switch (scope) {
    case 'all':
      return true;
    case 'branch':
      return actor.branches.includes(appointment.branchId);
    case 'assigned':
      return actor.assignedCustomerKeys.includes(appointment.customerKey);
    case 'own':
      return isPerformer(actor, appointment);
  }
}

function permissionAccess(
  actor: AppointmentActor,
  appointment: BuiltAppointment,
  permission: AppointmentPermission,
): AppointmentAccess {
  const scope = grantsOf(actor)[permission];
  if (scope === undefined) return 'forbidden';
  return reaches(actor, appointment, scope) ? 'ok' : 'notfound';
}

function isInTenant(actor: AppointmentActor, appointment: BuiltAppointment): boolean {
  return (actor.tenant ?? 'main') === appointment.tenant;
}

/** GET access: missing appointment.view is 403; an invisible appointment or other tenant is 404. */
export function appointmentReach(
  actor: AppointmentActor,
  appointment: BuiltAppointment,
): AppointmentAccess {
  if (!isInTenant(actor, appointment)) return 'notfound';
  return permissionAccess(actor, appointment, 'appointment.view');
}

/** Access checks for the staff transition routes; transition validity is checked separately. */
export function transitionAllowed(
  actor: AppointmentActor,
  route: AppointmentTransition,
  appointment: BuiltAppointment,
): AppointmentAccess {
  if (!isInTenant(actor, appointment)) return 'notfound';

  if (route === 'confirm' || route === 'propose' || route === 'reject') {
    return permissionAccess(actor, appointment, 'appointment.approve');
  }

  if (route === 'check-in') {
    const grants = grantsOf(actor);
    const approve = grants['appointment.approve'];
    const create = grants['appointment.create'];
    const view = grants['appointment.view'];
    if (approve === undefined && create === undefined && view === undefined) return 'forbidden';
    const deskReach =
      (approve !== undefined && reaches(actor, appointment, approve)) ||
      (create !== undefined && reaches(actor, appointment, create));
    if (deskReach) return 'ok';
    // Q-40 amendment (owner, 19/12/2026): the assigned performer may check in their own booking.
    if (view !== undefined && isPerformer(actor, appointment)) return 'ok';
    return 'notfound';
  }

  if (route === 'no-show' || route === 'cancel') {
    const grants = grantsOf(actor);
    const approve = grants['appointment.approve'];
    const create = grants['appointment.create'];
    if (approve === undefined && create === undefined) return 'forbidden';
    const deskReach =
      (approve !== undefined && reaches(actor, appointment, approve)) ||
      (create !== undefined && reaches(actor, appointment, create));
    if (!deskReach) return 'notfound';
    if (route === 'cancel' && appointment.status === 'proposed') {
      return approve !== undefined && reaches(actor, appointment, approve) ? 'ok' : 'forbidden';
    }
    return 'ok';
  }

  const grants = grantsOf(actor);
  const approve = grants['appointment.approve'];
  const view = grants['appointment.view'];
  if (approve !== undefined && reaches(actor, appointment, approve)) return 'ok';
  if (isPerformer(actor, appointment) && view !== undefined) return 'ok';
  // Any view scope admits the function; without approval reach or performer identity, hide the row.
  if (approve !== undefined || view !== undefined) return 'notfound';
  return 'forbidden';
}
