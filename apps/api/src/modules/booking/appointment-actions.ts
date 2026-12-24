import { canTransition, scopeOf, type EffectivePermissions, type Scope } from '@spamkt/shared';
import { resolveTransitionAccess, TRANSITION_POLICY } from './appointment-transition-policy.js';
import type { TransitionRoute } from './appointment-transition-policy.js';

const routes = [
  'confirm',
  'propose',
  'reject',
  'check-in',
  'cancel',
  'no-show',
  'start',
  'complete',
] as const;
export const APPOINTMENT_ACTIONS = [...routes, 'delete', 'edit'] as const;
type AppointmentAction = (typeof APPOINTMENT_ACTIONS)[number];

type AppointmentActionsInput = {
  status: string;
  performerUserId: string | null;
  startsAt: Date | string | number;
};

/** Resolve only the actions whose transition, effective permission scope, and row scope all match. */
export function allowedActionsOf(
  appointment: AppointmentActionsInput,
  permissions: EffectivePermissions,
  actorUserId: string,
  scopeCovers: (action: TransitionRoute | 'edit', scope: Scope) => boolean,
  now: number,
): AppointmentAction[] {
  const actions: AppointmentAction[] = [];
  const startsAt = new Date(appointment.startsAt).getTime();
  for (const route of routes) {
    const policy = TRANSITION_POLICY[route];
    if (!canTransition(appointment.status, policy.to)) continue;
    if (route === 'confirm' && appointment.status === 'proposed') continue;
    if (route === 'no-show' && (!Number.isFinite(startsAt) || now < startsAt)) continue;
    if (route === 'cancel' && appointment.status === 'proposed') {
      const approval = scopeOf(permissions, 'appointment.approve');
      // The confirm coverage column contains approval scopes only; cancel includes create scopes.
      if (!approval || !scopeCovers('confirm', approval)) continue;
    }
    const access = resolveTransitionAccess(route, permissions);
    const inScope = access.scopes.some((scope) => scopeCovers(route, scope));
    const performerMay =
      access.performerMay &&
      appointment.performerUserId?.toLowerCase() === actorUserId.toLowerCase();
    if (inScope || performerMay) actions.push(route);
  }
  if (actions.includes('cancel')) actions.push('delete');
  const approve = scopeOf(permissions, 'appointment.approve');
  if (
    approve &&
    scopeCovers('edit', approve) &&
    (appointment.status === 'pending' || appointment.status === 'confirmed')
  )
    actions.push('edit');
  return actions;
}
