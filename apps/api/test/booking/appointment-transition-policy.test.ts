import { expect, it } from 'vitest';
import {
  TRANSITION_POLICY,
  resolveTransitionAccess,
} from '../../src/modules/booking/appointment-transition-policy.js';
const expected = {
  confirm: { to: 'confirmed', permissions: ['appointment.approve'], performerMay: false },
  propose: { to: 'proposed', permissions: ['appointment.approve'], performerMay: false },
  reject: { to: 'rejected', permissions: ['appointment.approve'], performerMay: false },
  'check-in': {
    to: 'checked_in',
    permissions: ['appointment.approve', 'appointment.create'],
    performerMay: true,
  },
  'no-show': {
    to: 'no_show',
    permissions: ['appointment.approve', 'appointment.create'],
    performerMay: false,
  },
  cancel: {
    to: 'cancelled',
    permissions: ['appointment.approve', 'appointment.create'],
    performerMay: false,
  },
  start: { to: 'in_progress', permissions: ['appointment.approve'], performerMay: true },
  complete: { to: 'completed', permissions: ['appointment.approve'], performerMay: true },
};
it('matches the literal Q-40 (2a) matrix', () => expect(TRANSITION_POLICY).toEqual(expected));
it('detects a loosened confirm permission', () => {
  const loosened = {
    ...TRANSITION_POLICY,
    confirm: {
      ...TRANSITION_POLICY.confirm,
      permissions: ['appointment.approve', 'appointment.create'],
    },
  };
  expect(() => expect(loosened).toEqual(expected)).toThrow();
});
it.each(Object.keys(expected) as (keyof typeof expected)[])(
  '%s never borrows another permission scope',
  (route) => {
    const p = {
      isOwner: false,
      permissions: {
        'appointment.create': { all: false, branchIds: [], assigned: true, own: false },
      },
    };
    const access = resolveTransitionAccess(route, p);
    const desk = ['check-in', 'no-show', 'cancel'].includes(route);
    expect(access.scopes).toHaveLength(desk ? 1 : 0);
    expect(access.allowed).toBe(desk);
  },
);
it('permits performer access only with appointment.view and only for check-in/start/complete', () => {
  const p = {
    isOwner: false,
    permissions: {
      'appointment.view': { all: false, branchIds: [], assigned: false, own: true },
    },
  };
  expect(resolveTransitionAccess('check-in', p)).toMatchObject({
    performerMay: true,
    allowed: true,
  });
  expect(resolveTransitionAccess('start', p).performerMay).toBe(true);
  expect(resolveTransitionAccess('complete', p).allowed).toBe(true);
  expect(resolveTransitionAccess('confirm', p).allowed).toBe(false);
  expect(resolveTransitionAccess('cancel', p).allowed).toBe(false);
  expect(resolveTransitionAccess('start', { isOwner: false, permissions: {} }).allowed).toBe(false);
  expect(resolveTransitionAccess('check-in', { isOwner: false, permissions: {} }).allowed).toBe(
    false,
  );
});
