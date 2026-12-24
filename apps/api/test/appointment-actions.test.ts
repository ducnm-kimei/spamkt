import { describe, expect, it } from 'vitest';
import type { EffectivePermissions, Scope } from '@spamkt/shared';
import { allowedActionsOf } from '../src/modules/booking/appointment-actions.js';

const actor = '00000000-0000-7000-8000-000000000001';
const other = '00000000-0000-7000-8000-000000000002';
const scope = (all = false, assigned = false, own = false): Scope => ({
  all,
  branchIds: all ? [] : ['00000000-0000-7000-8000-000000000003'],
  assigned,
  own,
});
const perms = (
  permissions: EffectivePermissions['permissions'],
  isOwner = false,
): EffectivePermissions => ({
  isOwner,
  permissions,
});
const row = (status: string, performerUserId = other, startsAt = 2_000) => ({
  status,
  performerUserId,
  startsAt,
});
const actions = (
  appointment: ReturnType<typeof row>,
  permissions: EffectivePermissions,
  covers = () => true,
  now = 1_000,
) => allowedActionsOf(appointment, permissions, actor, covers, now);
const all = scope(true);

describe('allowedActionsOf', () => {
  it.each([
    ['owner', perms({ 'appointment.approve': all }, true)],
    ['branch manager', perms({ 'appointment.approve': scope(), 'appointment.view': scope() })],
  ])('returns pending transitions and edit for %s', (_role, permission) => {
    expect(actions(row('pending'), permission)).toEqual(['confirm', 'propose', 'reject', 'edit']);
  });

  it.each([
    [1_000, ['check-in', 'cancel', 'delete']],
    [2_000, ['check-in', 'cancel', 'no-show', 'delete']],
  ])('shows assigned-sale actions at %i', (now, expected) => {
    expect(
      actions(
        row('confirmed'),
        perms({ 'appointment.create': scope(false, true), 'appointment.view': scope(false, true) }),
        () => true,
        now,
      ),
    ).toEqual(expected);
  });

  it('allows only the assigned KTV to check in, start and complete their appointments', () => {
    const p = perms({ 'appointment.view': scope(false, false, true) });
    expect(actions(row('confirmed', actor), p, () => false)).toEqual(['check-in']);
    expect(actions(row('confirmed', other), p, () => false)).toEqual([]);
    expect(actions(row('checked_in', actor), p, () => false)).toEqual(['start']);
    expect(actions(row('checked_in', other), p, () => false)).toEqual([]);
  });

  it('hides proposed cancel when create reaches the row but approval does not', () => {
    const permission = perms({ 'appointment.create': all, 'appointment.approve': scope() });
    expect(
      allowedActionsOf(row('proposed'), permission, actor, (action) => action === 'cancel', 1_000),
    ).toEqual([]);
  });

  it('fails closed for view-only, revoked, out-of-scope, proposed and terminal appointments', () => {
    expect(actions(row('pending'), perms({ 'appointment.view': all }))).toEqual([]);
    expect(actions(row('pending'), perms({}))).toEqual([]);
    expect(actions(row('pending'), perms({ 'appointment.approve': scope() }), () => false)).toEqual(
      [],
    );
    expect(actions(row('proposed'), perms({ 'appointment.approve': all }))).toEqual([
      'cancel',
      'delete',
    ]);
    expect(actions(row('proposed'), perms({ 'appointment.create': scope() }))).toEqual([]);
    expect(
      actions(
        row('proposed'),
        perms({ 'appointment.create': scope(), 'appointment.view': scope() }),
      ),
    ).toEqual([]);
  });

  it.each(['completed', 'cancelled', 'rejected', 'no_show'] as const)(
    'returns no actions for terminal status %s',
    (status) => expect(actions(row(status), perms({ 'appointment.approve': all }))).toEqual([]),
  );
});
