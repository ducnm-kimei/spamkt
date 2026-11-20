import { describe, expect, it } from 'vitest';
import {
  appointmentRecipientMatches,
  APPOINTMENT_RECIPIENT_RULES,
  type AppointmentRecipientRule,
} from './appointment-recipients.js';
import type { AppointmentActor, BuiltAppointment } from './appointment-access.js';

const q1Appointment: BuiltAppointment = {
  id: 'q1-appointment',
  branchId: 'q1',
  status: 'pending',
  customerKey: 'sale-customer',
  performerKey: 'technician',
  tenant: 'main',
};

const actors: Record<string, AppointmentActor> = {
  owner: { key: 'owner', branches: ['q1', 'q3'], assignedCustomerKeys: [] },
  managerQ1: { key: 'managerQ1', branches: ['q1'], assignedCustomerKeys: [] },
  managerQ3: { key: 'managerQ3', branches: ['q3'], assignedCustomerKeys: [] },
  viewOnly: { key: 'viewOnly', branches: ['q1'], assignedCustomerKeys: [] },
  sale: { key: 'sale', branches: ['q1'], assignedCustomerKeys: ['sale-customer'] },
  technician: { key: 'technician', branches: ['q1'], assignedCustomerKeys: [] },
  foreignOwner: {
    key: 'owner',
    branches: ['q1', 'q3'],
    assignedCustomerKeys: [],
    tenant: 'foreign',
  },
};

function row(channel: AppointmentRecipientRule['channel'], name: string) {
  const found = APPOINTMENT_RECIPIENT_RULES.find(
    (candidate) => candidate.channel === channel && candidate.name === name,
  );
  if (found === undefined) throw new Error(`APPOINTMENT_RECIPIENT_RULE_MISSING ${channel} ${name}`);
  return found;
}

describe('hand-authored appointment recipient rules', () => {
  it.each([
    {
      channel: 'realtime',
      name: 'appointment.changed',
      actor: actors.managerQ1!,
      appointment: q1Appointment,
      expected: true,
    },
    {
      channel: 'realtime',
      name: 'appointment.changed',
      actor: actors.managerQ3!,
      appointment: q1Appointment,
      expected: false,
    },
    {
      channel: 'realtime',
      name: 'appointments.pending_changed',
      actor: actors.viewOnly!,
      appointment: q1Appointment,
      expected: false,
    },
    {
      channel: 'realtime',
      name: 'appointments.pending_changed',
      actor: actors.managerQ1!,
      appointment: { ...q1Appointment, status: 'checked_in' },
      expected: false,
    },
    {
      channel: 'notification',
      name: 'appointment_pending_overdue',
      actor: actors.managerQ1!,
      appointment: q1Appointment,
      expected: true,
    },
    {
      channel: 'notification',
      name: 'appointment_pending_overdue',
      actor: actors.sale!,
      appointment: q1Appointment,
      expected: false,
    },
    {
      channel: 'push',
      name: 'appointment_pending_overdue',
      actor: actors.managerQ1!,
      appointment: q1Appointment,
      expected: true,
    },
    {
      channel: 'push',
      name: 'appointment_pending_overdue',
      actor: actors.sale!,
      appointment: q1Appointment,
      expected: false,
    },
    {
      channel: 'notification',
      name: 'appointment_assigned',
      actor: actors.technician!,
      appointment: q1Appointment,
      expected: true,
    },
    {
      channel: 'notification',
      name: 'appointment_assigned',
      actor: actors.technician!,
      appointment: { ...q1Appointment, performerKey: null },
      expected: false,
    },
    {
      channel: 'notification',
      name: 'appointment_assigned',
      actor: { ...actors.technician!, grants: {} },
      appointment: q1Appointment,
      expected: false,
    },
    {
      channel: 'realtime',
      name: 'appointment.changed',
      actor: actors.foreignOwner!,
      appointment: q1Appointment,
      expected: false,
    },
  ] as const)(
    '$channel $name: $actor.key recipient expectation',
    ({ channel, name, actor, appointment, expected }) => {
      expect(appointmentRecipientMatches(row(channel, name), actor, appointment)).toBe(expected);
    },
  );

  it('has one row per channel and appointment event or kind', () => {
    expect(APPOINTMENT_RECIPIENT_RULES.map(({ channel, name }) => `${channel}:${name}`)).toEqual([
      'realtime:appointment.changed',
      'realtime:appointments.pending_changed',
      'notification:appointment_pending',
      'notification:appointment_pending_overdue',
      'notification:appointment_proposal_failed',
      'notification:appointment_assigned',
      'push:appointment_pending',
      'push:appointment_pending_overdue',
      'push:appointment_proposal_failed',
      'push:appointment_assigned',
    ]);
  });
});
