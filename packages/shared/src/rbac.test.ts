import { describe, expect, it, vi } from 'vitest';
import {
  customRoleGrantSchema,
  type Permission,
  permissionGrantSchema,
  PERMISSIONS,
} from './permissions.ts';
import {
  effectivePermissionsOf,
  effectivePermissionsSchema,
  type EffectivePermissionsInput,
  type RoleAssignment,
  type Scope,
  scopeOf,
  scopeSchema,
} from './rbac.ts';
import { SYSTEM_ROLE_TEMPLATES, type SystemRoleKey } from './system-role-templates.ts';

// Sorted on purpose: A < B < C < X (archived).
const A = '01900000-0000-7000-8000-00000000000a';
const B = '01900000-0000-7000-8000-00000000000b';
const C = '01900000-0000-7000-8000-00000000000c';
const X = '01900000-0000-7000-8000-0000000000ff';
const ACTIVE = [A, B, C];

type Grant = readonly [string, string];
let roleSeq = 0;
const role = (grants: readonly Grant[], systemKey: SystemRoleKey | null = null) => ({
  id: `role-${++roleSeq}`,
  systemKey,
  grants: grants.map(([permission, scope]) => ({ permission, scope })),
});
const system = (key: SystemRoleKey) => ({
  ...role(Object.entries(SYSTEM_ROLE_TEMPLATES[key].grants) as Grant[], key),
  id: `system-${key}`,
});
const at = (branch: string | null, r: RoleAssignment['role']): RoleAssignment => ({
  branch: branch === null ? null : { id: branch, status: branch === X ? 'archived' : 'active' },
  role: r,
});
const of = (assignments: RoleAssignment[], over: Partial<EffectivePermissionsInput> = {}) =>
  effectivePermissionsOf({ userStatus: 'active', assignments, activeBranchIds: ACTIVE, ...over });

const ALL: Scope = { all: true, branchIds: [], assigned: false, own: false };
const scope = (parts: Partial<Scope>): Scope => ({
  all: false,
  branchIds: [],
  assigned: false,
  own: false,
  ...parts,
});

describe('effectivePermissionsOf: OR-unions of eligible assignments', () => {
  // [case, assignments, active branch ids, permission, expected scope]
  it.each<[string, RoleAssignment[], string[], Permission, Scope | undefined]>([
    [
      'branch grants at two branches unite',
      [at(B, role([['chat.view', 'branch']])), at(A, role([['chat.view', 'branch']]))],
      ACTIVE,
      'chat.view',
      scope({ branchIds: [A, B] }),
    ],
    [
      'a chain-wide branch grant covers every active branch',
      [at(null, role([['shift.manage', 'branch']]))],
      ACTIVE,
      'shift.manage',
      scope({ branchIds: ACTIVE }),
    ],
    [
      'a chain-wide branch grant with no active branch is no grant',
      [at(null, role([['shift.manage', 'branch']]))],
      [],
      'shift.manage',
      undefined,
    ],
    [
      'all absorbs branch grants',
      [at(A, role([['customer.view', 'branch']])), at(null, role([['customer.view', 'all']]))],
      ACTIVE,
      'customer.view',
      ALL,
    ],
    [
      'a branch-local all is still the whole tenant',
      [at(A, role([['customer.view', 'all']]))],
      ACTIVE,
      'customer.view',
      ALL,
    ],
    [
      'branch plus assigned stays a union, not the larger rank',
      [at(A, role([['customer.view', 'branch']])), at(null, role([['customer.view', 'assigned']]))],
      ACTIVE,
      'customer.view',
      scope({ branchIds: [A], assigned: true }),
    ],
    [
      'own, assigned and branch combine',
      [
        at(A, role([['appointment.view', 'own']])),
        at(B, role([['appointment.view', 'assigned']])),
        at(C, role([['appointment.view', 'branch']])),
      ],
      ACTIVE,
      'appointment.view',
      scope({ branchIds: [C], assigned: true, own: true }),
    ],
    [
      'assigned is not limited to the assignment branch',
      [at(B, role([['chat.send', 'assigned']]))],
      ACTIVE,
      'chat.send',
      scope({ assigned: true }),
    ],
    [
      'an archived branch assignment grants nothing',
      [at(X, role([['chat.view', 'all']]))],
      ACTIVE,
      'chat.view',
      undefined,
    ],
    [
      'an archived branch assignment adds nothing to a live one',
      [at(X, role([['chat.view', 'branch']])), at(A, role([['chat.view', 'branch']]))],
      ACTIVE,
      'chat.view',
      scope({ branchIds: [A] }),
    ],
    [
      'audit.view at branch grants nothing until S1-23',
      [at(A, role([['audit.view', 'branch']])), at(null, role([['audit.view', 'branch']]))],
      ACTIVE,
      'audit.view',
      undefined,
    ],
    [
      'audit.view at all still grants',
      [at(null, role([['audit.view', 'all']]))],
      ACTIVE,
      'audit.view',
      ALL,
    ],
    [
      'a role without that permission grants nothing',
      [at(A, role([['chat.view', 'branch']]))],
      ACTIVE,
      'chat.send',
      undefined,
    ],
  ])('%s', (_, assignments, activeBranchIds, permission, expected) => {
    const effective = of(assignments, { activeBranchIds });
    expect(scopeOf(effective, permission)).toEqual(expected);
    expect(effectivePermissionsSchema.parse(effective)).toEqual(effective);
  });

  it.each(['invited', 'disabled', '', 'ACTIVE'])(
    'a %j user has nothing, owner role or not',
    (status) => {
      expect(of([at(null, system('owner'))], { userStatus: status })).toEqual({
        isOwner: false,
        permissions: {},
      });
    },
  );

  it('empty or missing grants give nothing, never a shared object', () => {
    expect(of([])).toEqual({ isOwner: false, permissions: {} });
    expect(of([at(A, role([]))])).toEqual({ isOwner: false, permissions: {} });
    const first = of([], { userStatus: 'disabled' });
    (first.permissions as Record<string, Scope>)['chat.view'] = ALL; // a careless caller
    expect(of([], { userStatus: 'disabled' })).toEqual({ isOwner: false, permissions: {} });
  });

  it('ignores malformed security data instead of granting it', () => {
    const effective = of([
      at(
        A,
        role([
          ['chat.view', 'everything'],
          ['chat.*', 'all'],
          ['nope', 'all'],
        ]),
      ),
      at(
        A,
        role([
          ['tenant.settings', 'branch'],
          ['shift.register', 'all'],
        ]),
      ), // invalid pairs
      at(null, role([['channel.connect', 'all']])), // owner-only on a custom role
      {
        branch: { id: 'not-a-uuid', status: 'active' },
        role: role([['chat.send', 'branch']]),
      },
    ]);
    expect(effective).toEqual({ isOwner: false, permissions: {} });
  });

  it("validates a role's grants once, however many branches it is assigned at", () => {
    // System roles are checked with the plain grant schema (they may hold system-only grants).
    const custom = vi.spyOn(customRoleGrantSchema, 'safeParse');
    const plain = vi.spyOn(permissionGrantSchema, 'safeParse');
    const manager = system('manager');
    of([at(A, manager), at(B, manager), at(C, manager)]);
    expect(custom).toHaveBeenCalledTimes(0);
    expect(plain).toHaveBeenCalledTimes(manager.grants.length);
    custom.mockRestore();
    plain.mockRestore();
    const ownerPlain = vi.spyOn(permissionGrantSchema, 'safeParse');
    of([at(null, system('owner'))]);
    expect(ownerPlain).toHaveBeenCalledTimes(system('owner').grants.length);
    ownerPlain.mockRestore();
    // A custom role is checked with the custom-role schema.
    const customOnly = vi.spyOn(customRoleGrantSchema, 'safeParse');
    const clone = role([['chat.view', 'branch']]);
    of([at(A, clone), at(B, clone)]);
    expect(customOnly).toHaveBeenCalledTimes(clone.grants.length);
    customOnly.mockRestore();
  });

  // S15-03c: the Quản lý template holds channel.connect at branch (ADR 0003 M9).
  it.each<[string, SystemRoleKey | null, Scope | undefined]>([
    ['a system role keeps a system-only grant', 'manager', scope({ branchIds: [A] })],
    ['a custom role drops it', null, undefined],
  ])('system-only channel.connect: %s', (_, systemKey, expected) => {
    const r = role(Object.entries(SYSTEM_ROLE_TEMPLATES.manager.grants) as Grant[], systemKey);
    expect(scopeOf(of([at(A, r)]), 'channel.connect')).toEqual(expected);
  });

  it('keeps ownership a separate fact from the permissions held', () => {
    const owner = of([at(null, system('owner'))]);
    expect(owner.isOwner).toBe(true);
    expect(scopeOf(owner, 'channel.connect')).toEqual(ALL);
    expect(scopeOf(owner, 'customer.import')).toEqual(ALL);
    // A custom role with every permission at all is still not the owner.
    const grants = PERMISSIONS.map((p) => [p, 'all'] as const);
    const lookalike = of([at(null, role(grants))]);
    expect(lookalike.isOwner).toBe(false);
    expect(scopeOf(lookalike, 'channel.connect')).toBeUndefined();
    expect(scopeOf(lookalike, 'customer.export')).toEqual(ALL);
    // An archived-branch owner assignment (the DB refuses it; defense in depth) is not ownership.
    expect(of([at(X, system('owner'))]).isOwner).toBe(false);
  });

  it('turns the system templates into the expected unions', () => {
    const manager = of([at(B, system('manager'))]);
    expect(scopeOf(manager, 'customer.view')).toEqual(ALL); // S15-06a (ADR 0003 M6)
    expect(scopeOf(manager, 'channel.connect')).toEqual(scope({ branchIds: [B] })); // S15-03c
    expect(scopeOf(manager, 'customer.import')).toBeUndefined(); // off by default
    expect(scopeOf(manager, 'customer.export')).toBeUndefined(); // off by default
    const staff = of([at(A, system('sale')), at(C, system('technician'))]);
    expect(scopeOf(staff, 'customer.view')).toEqual(scope({ assigned: true }));
    expect(scopeOf(staff, 'shift.view')).toEqual(scope({ branchIds: [A, C] }));
    expect(scopeOf(staff, 'shift.register')).toEqual(scope({ own: true }));
    expect(scopeOf(staff, 'customer.clinical.view')).toEqual(scope({ assigned: true }));
  });
});

describe('scopeSchema: canonical unions only', () => {
  it.each<[string, unknown]>([
    ['all with other parts', { all: true, branchIds: [A], assigned: false, own: false }],
    ['all with a flag', { all: true, branchIds: [], assigned: true, own: false }],
    ['an empty union', { all: false, branchIds: [], assigned: false, own: false }],
    ['unsorted branches', { all: false, branchIds: [B, A], assigned: false, own: false }],
    ['duplicate branches', { all: false, branchIds: [A, A], assigned: false, own: false }],
    ['a non-uuid branch', { all: false, branchIds: ['x'], assigned: false, own: false }],
    ['an extra key', { all: true, branchIds: [], assigned: false, own: false, rank: 3 }],
  ])('rejects %s', (_, value) => {
    expect(scopeSchema.safeParse(value).success).toBe(false);
  });

  it('rejects unknown permissions in EffectivePermissions', () => {
    expect(
      effectivePermissionsSchema.safeParse({ isOwner: false, permissions: { 'chat.*': ALL } })
        .success,
    ).toBe(false);
  });
});
