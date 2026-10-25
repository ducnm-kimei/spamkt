import { describe, expect, it } from 'vitest';
import { type EffectivePermissions, effectivePermissionsOf, type Scope } from './rbac.ts';
import {
  canAssign,
  canGrantRole,
  coversAt,
  type EscalationVerdict,
  isNotWeakerThan,
  type RoleGrants,
} from './role-escalation.ts';
import { SYSTEM_ROLE_TEMPLATES, type SystemRoleKey } from './system-role-templates.ts';

const A = '01900000-0000-7000-8000-00000000000a';
const B = '01900000-0000-7000-8000-00000000000b';
const C = '01900000-0000-7000-8000-00000000000c';

type Grant = readonly [string, string];
const custom = (grants: readonly Grant[]): RoleGrants => ({
  systemKey: null,
  grants: grants.map(([permission, scope]) => ({ permission, scope })),
});
const system = (key: SystemRoleKey): RoleGrants => ({
  systemKey: key,
  grants: Object.entries(SYSTEM_ROLE_TEMPLATES[key].grants).map(([permission, scope]) => ({
    permission,
    scope: scope as string,
  })),
});
/** Effective permissions of an active user with these (location, role) assignments. */
const user = (...assignments: [string | null, RoleGrants][]): EffectivePermissions =>
  effectivePermissionsOf({
    userStatus: 'active',
    activeBranchIds: [A, B, C],
    assignments: assignments.map(([branch, role], i) => ({
      branch: branch === null ? null : { id: branch, status: 'active' },
      role: { id: `role-${i}`, ...role },
    })),
  });

const owner = user([null, system('owner')]);
const managerA = user([A, system('manager')]);
const managerAB = user([A, system('manager')], [B, system('manager')]);
/** A branch-local `all`: user.manage at A only, customer.view at all (any branch row). */
const localAll = user([
  A,
  custom([
    ['user.manage', 'branch'],
    ['role.manage', 'branch'],
    ['customer.view', 'all'],
  ]),
]);
const sale = system('sale');
const ok: EscalationVerdict = { ok: true };
const refused = (
  reason: Extract<EscalationVerdict, { ok: false }>['reason'],
): EscalationVerdict => ({
  ok: false,
  reason,
});

describe('coversAt: the documented hierarchy with explicit branch coverage', () => {
  const s = (parts: Partial<Scope>): Scope => ({
    all: false,
    branchIds: [],
    assigned: false,
    own: false,
    ...parts,
  });
  it.each<
    [string, Scope | undefined, 'own' | 'assigned' | 'branch' | 'all', string | null, boolean]
  >([
    ['nothing covers nothing', undefined, 'own', A, false],
    ['all covers all anywhere', s({ all: true }), 'all', null, true],
    ['branch never covers all', s({ branchIds: [A, B, C] }), 'all', A, false],
    ['branch at the location', s({ branchIds: [A] }), 'branch', A, true],
    ['branch at another location', s({ branchIds: [A] }), 'branch', B, false],
    ['branch never covers chain-wide', s({ branchIds: [A, B, C] }), 'branch', null, false],
    ['assigned by assigned', s({ assigned: true }), 'assigned', B, true],
    ['assigned by branch at the location', s({ branchIds: [B] }), 'assigned', B, true],
    ['assigned not by own', s({ own: true }), 'assigned', A, false],
    ['own by assigned', s({ assigned: true }), 'own', null, true],
    ['own by own', s({ own: true }), 'own', C, true],
  ])('%s', (_, actor, scope, location, expected) => {
    expect(coversAt(actor, scope, location)).toBe(expected);
  });
});

describe('canAssign: giving a role to a staff member at a location', () => {
  const plain = { isOwner: false };
  it.each<[string, EffectivePermissions, RoleGrants, string | null, boolean, EscalationVerdict]>([
    ['manager assigns sale at own branch', managerA, sale, A, false, ok],
    ['manager at A cannot assign at B', managerA, sale, B, false, refused('OUTSIDE_SCOPE')],
    ['manager cannot assign chain-wide', managerAB, sale, null, false, refused('OUTSIDE_SCOPE')],
    [
      'no user.manage at all',
      user([A, system('doctor')]),
      sale,
      A,
      false,
      refused('PERMISSION_DENIED'),
    ],
    [
      'role above the actor at that branch (customer.export)',
      managerA,
      custom([['customer.export', 'branch']]),
      A,
      false,
      refused('ROLE_ESCALATION'),
    ],
    [
      'branch-level grant within the actor branch',
      managerAB,
      custom([['shift.manage', 'branch']]),
      B,
      false,
      ok,
    ],
    [
      'a branch-local all may pass on all of that permission',
      localAll,
      custom([['customer.view', 'all']]),
      A,
      false,
      ok,
    ],
    [
      'doctor template (customer.view all) is above a branch manager',
      managerA,
      system('doctor'),
      A,
      false,
      refused('ROLE_ESCALATION'),
    ],
    [
      'only an owner hands out the owner role',
      managerA,
      system('owner'),
      null,
      false,
      refused('OWNER_TARGET'),
    ],
    ['an owner hands out the owner role', owner, system('owner'), null, false, ok],
    ['only an owner acts on an owner', managerA, sale, A, true, refused('OWNER_TARGET')],
    ['an owner acts on an owner', owner, sale, A, true, ok],
    [
      'an unknown grant is never assigned',
      owner,
      custom([['chat.*', 'all']]),
      A,
      false,
      refused('INVALID_GRANT'),
    ],
  ])('%s', (_, actor, role, location, targetOwner, expected) => {
    expect(
      canAssign(actor, { role, location, target: targetOwner ? { isOwner: true } : plain }),
    ).toEqual(expected);
  });
});

describe('canGrantRole: creating or changing a custom role', () => {
  type Input = {
    current: { systemKey: SystemRoleKey | null } | null;
    locations: (string | null)[];
  };
  const create: Input = { current: null, locations: [] };
  const change = (...locations: (string | null)[]): Input => ({
    current: { systemKey: null },
    locations,
  });
  it.each<[string, EffectivePermissions, Input, readonly Grant[], EscalationVerdict]>([
    ['owner creates any non-owner-only role', owner, create, [['customer.export', 'all']], ok],
    ['manager creates a branch role', managerA, create, [['chat.view', 'branch']], ok],
    [
      'manager cannot create an all grant',
      managerA,
      create,
      [['chat.view', 'all']],
      refused('ROLE_ESCALATION'),
    ],
    [
      'manager cannot grant what they lack',
      managerA,
      create,
      [['audit.view', 'branch']],
      refused('ROLE_ESCALATION'),
    ],
    [
      'owner-only permissions go to no custom role',
      owner,
      create,
      [['channel.connect', 'all']],
      refused('OWNER_ONLY'),
    ],
    [
      'system roles are read-only',
      owner,
      { current: { systemKey: 'sale' }, locations: [] },
      [['chat.view', 'assigned']],
      refused('SYSTEM_ROLE'),
    ],
    [
      'the owner role is read-only too',
      owner,
      { current: { systemKey: 'owner' }, locations: [null] },
      [],
      refused('SYSTEM_ROLE'),
    ],
    [
      'no role.manage',
      user([A, system('sale')]),
      create,
      [['chat.view', 'assigned']],
      refused('PERMISSION_DENIED'),
    ],
    [
      'an invalid scope pair is refused',
      owner,
      create,
      [['tenant.settings', 'branch']],
      refused('INVALID_GRANT'),
    ],
    [
      'change assigned at the actor branches only',
      managerAB,
      change(A, B),
      [['chat.view', 'branch']],
      ok,
    ],
    [
      'change assigned also at C: every location is checked',
      managerAB,
      change(A, C),
      [['chat.view', 'branch']],
      refused('OUTSIDE_SCOPE'),
    ],
    [
      'change of a role assigned chain-wide needs all',
      managerAB,
      change(A, null),
      [['chat.view', 'assigned']],
      refused('OUTSIDE_SCOPE'),
    ],
    ['owner changes a role used chain-wide', owner, change(null, A), [['chat.view', 'branch']], ok],
  ])('%s', (_, actor, input, next, expected) => {
    expect(
      canGrantRole(actor, {
        ...input,
        next: next.map(([permission, scope]) => ({ permission, scope })),
      }),
    ).toEqual(expected);
  });
});

describe('isNotWeakerThan', () => {
  it.each<[string, EffectivePermissions, EffectivePermissions, (string | null)[], boolean]>([
    ['owner vs manager', owner, managerA, [A], true],
    ['manager vs owner', managerAB, owner, [null], false],
    ['owner vs owner', owner, owner, [null], true],
    ['manager vs sale at the same branch', managerA, user([A, sale]), [A], true],
    [
      'manager at A vs sale at B (branch-scoped shift.view at B)',
      managerA,
      user([B, sale]),
      [B],
      false,
    ],
    ['manager vs doctor (customer.view all)', managerA, user([A, system('doctor')]), [A], false],
    ['manager at A+B vs manager at A', managerAB, managerA, [A], true],
    ['manager at A vs manager at A+B', managerA, managerAB, [A, B], false],
    ['anyone vs a user with nothing', user([A, system('sale')]), user(), [], true],
  ])('%s', (_, actor, target, locations, expected) => {
    expect(isNotWeakerThan(actor, target, locations)).toBe(expected);
  });
});
