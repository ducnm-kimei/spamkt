import { describe, expect, it } from 'vitest';
import {
  APPOINTMENT_ROLE_GRANTS,
  appointmentReach,
  transitionAllowed,
  type AppointmentActor,
  type BuiltAppointment,
} from './appointment-access.js';

const owners = ['q1', 'q3'] as const;
const actors: Record<string, AppointmentActor> = {
  owner: { key: 'owner', branches: owners, assignedCustomerKeys: [] },
  managerQ1: { key: 'managerQ1', branches: ['q1'], assignedCustomerKeys: [] },
  managerQ3: { key: 'managerQ3', branches: ['q3'], assignedCustomerKeys: [] },
  doctor: { key: 'doctor', branches: owners, assignedCustomerKeys: [] },
  sale: { key: 'sale', branches: ['q1'], assignedCustomerKeys: ['sale-customer'] },
  technician: { key: 'technician', branches: ['q1'], assignedCustomerKeys: [] },
  viewOnly: { key: 'viewOnly', branches: ['q1'], assignedCustomerKeys: [] },
  settingsOnly: { key: 'settingsOnly', branches: ['q1'], assignedCustomerKeys: [] },
  createOnly: { key: 'createOnly', branches: ['q1'], assignedCustomerKeys: [] },
};

const q1Assigned: BuiltAppointment = {
  id: 'a-q1-assigned',
  branchId: 'q1',
  status: 'confirmed',
  customerKey: 'sale-customer',
  performerKey: 'technician',
  tenant: 'main',
};
const q1Other: BuiltAppointment = {
  ...q1Assigned,
  id: 'a-q1-other',
  customerKey: 'other-customer',
};
const q3Appointment: BuiltAppointment = {
  ...q1Assigned,
  id: 'a-q3',
  branchId: 'q3',
};
const foreignAppointment: BuiltAppointment = {
  ...q1Assigned,
  id: 'a-foreign',
  tenant: 'foreign',
};
const otherPerformer: BuiltAppointment = { ...q1Assigned, performerKey: 'someone-else' };
const emptyAppointment: BuiltAppointment = { ...q1Assigned, performerKey: null };

describe('hand-authored appointment permission grants', () => {
  it('records permissions.md §2 role grants and the three focused custom roles', () => {
    expect(APPOINTMENT_ROLE_GRANTS).toEqual({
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
    });
  });
});

describe('appointment access outcomes', () => {
  it.each([
    ['owner', foreignAppointment, 'notfound'],
    ['managerQ1', q3Appointment, 'notfound'],
    ['managerQ1', q1Assigned, 'ok'],
    ['managerQ3', q3Appointment, 'ok'],
    ['managerQ3', q1Assigned, 'notfound'],
    ['sale', q1Assigned, 'ok'],
    ['sale', q1Other, 'notfound'],
    ['technician', q1Assigned, 'ok'],
    ['technician', otherPerformer, 'notfound'],
    ['viewOnly', q1Assigned, 'ok'],
    ['settingsOnly', q1Assigned, 'forbidden'],
  ] as const)('%s sees %s as %s', (actor, appointment, expected) => {
    expect(appointmentReach(actors[actor]!, appointment)).toBe(expected);
  });
});

describe('appointment transition outcomes', () => {
  it.each([
    ['managerQ1', 'confirm', q3Appointment, 'notfound'],
    ['managerQ1', 'confirm', q1Assigned, 'ok'],
    ['managerQ1', 'propose', q1Assigned, 'ok'],
    ['managerQ1', 'reject', q1Assigned, 'ok'],
    ['sale', 'check-in', q1Assigned, 'ok'],
    ['sale', 'check-in', q1Other, 'notfound'],
    ['sale', 'confirm', q1Assigned, 'forbidden'],
    ['sale', 'start', q1Assigned, 'notfound'],
    ['sale', 'complete', q1Assigned, 'notfound'],
    ['createOnly', 'cancel', q1Assigned, 'ok'],
    ['sale', 'cancel', { ...q1Assigned, status: 'proposed' }, 'forbidden'],
    ['createOnly', 'cancel', { ...q1Assigned, status: 'proposed' }, 'forbidden'],
    ['createOnly', 'cancel', { ...q3Appointment, status: 'proposed' }, 'notfound'],
    ['managerQ1', 'cancel', { ...q1Assigned, status: 'proposed' }, 'ok'],
    ['managerQ1', 'cancel', { ...q3Appointment, status: 'proposed' }, 'notfound'],
    ['owner', 'cancel', { ...q1Assigned, status: 'proposed' }, 'ok'],
    ['createOnly', 'start', q1Assigned, 'forbidden'],
    ['createOnly', 'complete', q1Assigned, 'forbidden'],
    ['technician', 'start', q1Assigned, 'ok'],
    ['technician', 'complete', q1Assigned, 'ok'],
    ['technician', 'check-in', q1Assigned, 'ok'],
    ['technician', 'check-in', otherPerformer, 'notfound'],
    ['viewOnly', 'check-in', q1Assigned, 'notfound'],
    ['settingsOnly', 'check-in', q1Assigned, 'forbidden'],
    ['technician', 'start', otherPerformer, 'notfound'],
    ['viewOnly', 'cancel', q1Assigned, 'forbidden'],
    ['viewOnly', 'start', q1Assigned, 'notfound'],
    ['viewOnly', 'complete', q1Assigned, 'notfound'],
    ['managerQ1', 'start', q3Appointment, 'notfound'],
    ['managerQ1', 'complete', q3Appointment, 'notfound'],
    ['settingsOnly', 'confirm', q1Assigned, 'forbidden'],
    ['technician-no-view', 'start', q1Assigned, 'forbidden'],
    ['technician-no-view', 'complete', q1Assigned, 'forbidden'],
    ['technician', 'start', emptyAppointment, 'notfound'],
    ['owner', 'no-show', q1Assigned, 'ok'],
  ] as const)('%s %s on %s returns %s', (actorKey, route, appointment, expected) => {
    const actor =
      actorKey === 'technician-no-view' ? { ...actors.technician!, grants: {} } : actors[actorKey]!;
    expect(transitionAllowed(actor, route, appointment)).toBe(expected);
  });

  it.each(['own', 'assigned', 'branch', 'all'] as const)(
    'view at %s admits the function but only the performer can start/complete without approval',
    (scope) => {
      const actor: AppointmentActor = {
        ...actors.technician!,
        grants: { 'appointment.view': scope },
      };
      for (const route of ['check-in', 'start', 'complete'] as const) {
        expect(transitionAllowed(actor, route, otherPerformer)).toBe('notfound');
        expect(transitionAllowed(actor, route, q1Assigned)).toBe('ok');
      }
    },
  );

  it('refuses a proposal in create reach when approval exists only at another branch', () => {
    const actor: AppointmentActor = {
      ...actors.managerQ1!,
      grants: { 'appointment.create': 'all', 'appointment.approve': 'branch' },
    };
    expect(transitionAllowed(actor, 'cancel', { ...q3Appointment, status: 'proposed' })).toBe(
      'forbidden',
    );
  });
});
