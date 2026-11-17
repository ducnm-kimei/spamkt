import {
  scopeOf,
  type EffectivePermissions,
  type Permission,
  type AppointmentStatus,
} from '@spamkt/shared';
const approval = ['appointment.approve'] as const;
const desk = ['appointment.approve', 'appointment.create'] as const;
type Policy = { to: AppointmentStatus; permissions: readonly Permission[]; performerMay: boolean };
export const TRANSITION_POLICY = {
  confirm: { to: 'confirmed', permissions: approval, performerMay: false },
  propose: { to: 'proposed', permissions: approval, performerMay: false },
  reject: { to: 'rejected', permissions: approval, performerMay: false },
  'check-in': { to: 'checked_in', permissions: desk, performerMay: false },
  'no-show': { to: 'no_show', permissions: desk, performerMay: false },
  cancel: { to: 'cancelled', permissions: desk, performerMay: false },
  start: { to: 'in_progress', permissions: approval, performerMay: true },
  complete: { to: 'completed', permissions: approval, performerMay: true },
} as const satisfies Record<string, Policy>;
export type TransitionRoute = keyof typeof TRANSITION_POLICY;
/** Resolve only action-specific scopes. The repository applies them to the appointment. */
export function resolveTransitionAccess(route: TransitionRoute, p: EffectivePermissions) {
  const policy = TRANSITION_POLICY[route];
  const scopes = policy.permissions.flatMap((key) => {
    const scope = scopeOf(p, key);
    return scope ? [scope] : [];
  });
  const performerMay = policy.performerMay && scopeOf(p, 'appointment.view') !== undefined;
  return { scopes, performerMay, allowed: scopes.length > 0 || performerMay };
}
