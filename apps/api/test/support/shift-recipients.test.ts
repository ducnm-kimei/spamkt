import { describe, expect, it } from 'vitest';
import {
  shiftRecipientMatches,
  SHIFT_RECIPIENT_RULES,
  type ShiftActor,
  type ShiftRecipientRule,
  type ShiftSubject,
} from './shift-recipients.js';

const actors: Record<string, ShiftActor> = {
  managerQ1: {
    key: 'managerQ1',
    branches: ['q1'],
    grants: {
      'shift.manage': 'branch',
      'shift.view': 'branch',
      'appointment.view': 'branch',
      'appointment.approve': 'branch',
    },
  },
  managerQ3: {
    key: 'managerQ3',
    branches: ['q3'],
    grants: {
      'shift.manage': 'branch',
      'shift.view': 'branch',
      'appointment.view': 'branch',
      'appointment.approve': 'branch',
    },
  },
  technicianA: {
    key: 'technicianA',
    branches: ['q1'],
    grants: { 'shift.view': 'own', 'shift.register': 'own' },
  },
  technicianB: {
    key: 'technicianB',
    branches: ['q1'],
    grants: { 'shift.view': 'own', 'shift.register': 'own' },
  },
  viewerQ1: { key: 'viewerQ1', branches: ['q1'], grants: { 'shift.view': 'branch' } },
  nobody: { key: 'nobody', branches: ['q1'], grants: {} },
  foreignOwner: {
    key: 'foreignOwner',
    tenant: 'foreign',
    branches: ['q1', 'q3'],
    grants: {
      'shift.manage': 'all',
      'shift.view': 'all',
      'appointment.view': 'all',
      'appointment.approve': 'all',
    },
  },
};

const q1: ShiftSubject = { tenant: 'main', branchId: 'q1' };

function row(channel: ShiftRecipientRule['channel'], name: string) {
  const found = SHIFT_RECIPIENT_RULES.find((r) => r.channel === channel && r.name === name);
  if (found === undefined) throw new Error(`SHIFT_RECIPIENT_RULE_MISSING ${channel} ${name}`);
  return found;
}

describe('hand-authored shift recipient rules', () => {
  it.each([
    // shift.changed: branch view always, own view only when listed, nobody else
    ['realtime', 'shift.changed', 'managerQ1', { ...q1, peopleKeys: ['technicianA'] }, true],
    ['realtime', 'shift.changed', 'viewerQ1', { ...q1, peopleKeys: ['technicianA'] }, true],
    ['realtime', 'shift.changed', 'technicianA', { ...q1, peopleKeys: ['technicianA'] }, true],
    ['realtime', 'shift.changed', 'technicianB', { ...q1, peopleKeys: ['technicianA'] }, false],
    ['realtime', 'shift.changed', 'technicianA', { ...q1, peopleKeys: ['technicianB'] }, false],
    ['realtime', 'shift.changed', 'managerQ3', { ...q1, peopleKeys: ['technicianA'] }, false],
    ['realtime', 'shift.changed', 'nobody', { ...q1, peopleKeys: ['technicianA'] }, false],
    ['realtime', 'shift.changed', 'foreignOwner', { ...q1, peopleKeys: ['technicianA'] }, false],
    // time_off.changed: manager of the branch, or the person with shift.register
    ['realtime', 'time_off.changed', 'managerQ1', { ...q1, personKey: 'technicianA' }, true],
    ['realtime', 'time_off.changed', 'technicianA', { ...q1, personKey: 'technicianA' }, true],
    ['realtime', 'time_off.changed', 'technicianB', { ...q1, personKey: 'technicianA' }, false],
    ['realtime', 'time_off.changed', 'viewerQ1', { ...q1, personKey: 'technicianA' }, false],
    ['realtime', 'time_off.changed', 'managerQ3', { ...q1, personKey: 'technicianA' }, false],
    ['realtime', 'time_off.changed', 'foreignOwner', { ...q1, personKey: 'technicianA' }, false],
    // appointments.pending_changed: view and approve covering the branch
    ['realtime', 'appointments.pending_changed', 'managerQ1', q1, true],
    ['realtime', 'appointments.pending_changed', 'viewerQ1', q1, false],
    ['realtime', 'appointments.pending_changed', 'managerQ3', q1, false],
    // time_off_requested: managers of the branch except the requester
    [
      'notification',
      'time_off_requested',
      'managerQ1',
      { ...q1, requesterKey: 'technicianA' },
      true,
    ],
    [
      'notification',
      'time_off_requested',
      'managerQ1',
      { ...q1, requesterKey: 'managerQ1' },
      false,
    ],
    [
      'notification',
      'time_off_requested',
      'technicianA',
      { ...q1, requesterKey: 'technicianA' },
      false,
    ],
    ['push', 'time_off_requested', 'managerQ3', { ...q1, requesterKey: 'technicianA' }, false],
    // time_off_decided: the person only, never the decider
    [
      'notification',
      'time_off_decided',
      'technicianA',
      { ...q1, personKey: 'technicianA', deciderKey: 'managerQ1' },
      true,
    ],
    [
      'notification',
      'time_off_decided',
      'managerQ1',
      { ...q1, personKey: 'technicianA', deciderKey: 'managerQ1' },
      false,
    ],
    [
      'push',
      'time_off_decided',
      'managerQ1',
      { ...q1, personKey: 'managerQ1', deciderKey: 'managerQ1' },
      false,
    ],
    [
      'push',
      'time_off_decided',
      'technicianB',
      { ...q1, personKey: 'technicianA', deciderKey: 'managerQ1' },
      false,
    ],
    // shift_changed: each listed person with view of the branch
    [
      'notification',
      'shift_changed',
      'technicianA',
      { ...q1, peopleKeys: ['technicianA'], changerKey: 'managerQ1' },
      true,
    ],
    [
      'notification',
      'shift_changed',
      'technicianB',
      { ...q1, peopleKeys: ['technicianA'], changerKey: 'managerQ1' },
      false,
    ],
    [
      'push',
      'shift_changed',
      'viewerQ1',
      { ...q1, peopleKeys: ['technicianA'], changerKey: 'managerQ1' },
      false,
    ],
    [
      'push',
      'shift_changed',
      'nobody',
      { ...q1, peopleKeys: ['nobody'], changerKey: 'managerQ1' },
      false,
    ],
    // appointments_affected: approvers (with view) of the branch
    ['notification', 'appointments_affected', 'managerQ1', q1, true],
    ['push', 'appointments_affected', 'managerQ3', q1, false],
    ['push', 'appointments_affected', 'technicianA', q1, false],
    ['push', 'appointments_affected', 'foreignOwner', q1, false],
  ] as const)('%s %s: %s -> %j = %s', (channel, name, who, subject, expected) => {
    expect(shiftRecipientMatches(row(channel, name), actors[who]!, subject)).toBe(expected);
  });

  it('has one row per channel and event or kind', () => {
    expect(SHIFT_RECIPIENT_RULES.map(({ channel, name }) => `${channel}:${name}`)).toEqual([
      'realtime:shift.changed',
      'realtime:time_off.changed',
      'realtime:appointments.pending_changed',
      'notification:time_off_requested',
      'notification:time_off_decided',
      'notification:shift_changed',
      'notification:appointments_affected',
      'push:time_off_requested',
      'push:time_off_decided',
      'push:shift_changed',
      'push:appointments_affected',
    ]);
  });
});
