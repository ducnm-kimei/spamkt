import { describe, expect, it } from 'vitest';
import { type Permission, PERMISSIONS } from './permissions.ts';
import {
  effectivePermissionsOf,
  effectivePermissionsSchema,
  type EffectivePermissionsInput,
  narrowScope,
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
const role = (grants: readonly Grant[], systemKey: SystemRoleKey | null = null) => ({
  systemKey,
  grants: grants.map(([permission, scope]) => ({ permission, scope })),
});
const system = (key: SystemRoleKey) =>
  role(Object.entries(SYSTEM_ROLE_TEMPLATES[key].grants) as Grant[], key);
const at = (
  branch: string | null,
  r: RoleAssignment['role'],
  status = 'active',
): RoleAssignment => ({
  branch: branch === null ? null : { id: branch, status: branch === X ? 'archived' : status },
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
  it.each<[string, RoleAssignment[], Permission, Scope | undefined]>([
    [
      'branch grants at two branches unite',
      [at(B, role([['chat.view', 'branch']])), at(A, role([['chat.view', 'branch']]))],
      'chat.view',
      scope({ branchIds: [A, B] }),
    ],
    [
      'a chain-wide branch grant covers every active branch',
      [at(null, role([['shift.manage', 'branch']]))],
      'shift.manage',
      scope({ branchIds: ACTIVE }),
    ],
    [
      'all absorbs branch grants',
      [at(A, role([['customer.view', 'branch']])), at(null, role([['customer.view', 'all']]))],
      'customer.view',
      ALL,
    ],
    [
      'a branch-local all is still the whole tenant',
      [at(A, role([['customer.view', 'all']]))],
      'customer.view',
      ALL,
    ],
    [
      'branch plus assigned stays a union, not the larger rank',
      [at(A, role([['customer.view', 'branch']])), at(null, role([['customer.view', 'assigned']]))],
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
      'appointment.view',
      scope({ branchIds: [C], assigned: true, own: true }),
    ],
    [
      'assigned is not limited to the assignment branch',
      [at(B, role([['chat.send', 'assigned']]))],
      'chat.send',
      scope({ assigned: true }),
    ],
    [
      'an archived branch assignment grants nothing',
      [at(X, role([['chat.view', 'all']]))],
      'chat.view',
      undefined,
    ],
    [
      'an archived branch assignment adds nothing to a live one',
      [at(X, role([['chat.view', 'branch']])), at(A, role([['chat.view', 'branch']]))],
      'chat.view',
      scope({ branchIds: [A] }),
    ],
    [
      'a chain-wide branch grant with no active branch is no grant',
      [at(null, role([['shift.manage', 'branch']]))],
      'shift.manage',
      undefined,
    ],
    [
      'a role without that permission grants nothing',
      [at(A, role([['chat.view', 'branch']]))],
      'chat.send',
      undefined,
    ],
  ])('%s', (_, assignments, permission, expected) => {
    const activeBranchIds = _.includes('no active branch') ? [] : ACTIVE;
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

  it('empty or missing grants give nothing', () => {
    expect(of([])).toEqual({ isOwner: false, permissions: {} });
    expect(of([at(A, role([]))])).toEqual({ isOwner: false, permissions: {} });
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
      { branch: { id: 'not-a-uuid', status: 'active' }, role: role([['chat.send', 'branch']]) },
    ]);
    expect(effective).toEqual({ isOwner: false, permissions: {} });
  });

  it('keeps ownership a separate fact from the permissions held', () => {
    const owner = of([at(null, system('owner'))]);
    expect(owner.isOwner).toBe(true);
    expect(scopeOf(owner, 'channel.connect')).toEqual(ALL);
    // A custom role with every grantable permission at all is still not the owner.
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
    expect(scopeOf(manager, 'customer.view')).toEqual(scope({ branchIds: [B] }));
    expect(scopeOf(manager, 'customer.export')).toBeUndefined(); // off by default
    const sale = of([at(A, system('sale')), at(C, system('technician'))]);
    expect(scopeOf(sale, 'customer.view')).toEqual(scope({ assigned: true }));
    expect(scopeOf(sale, 'shift.view')).toEqual(scope({ branchIds: [A, C] }));
    expect(scopeOf(sale, 'shift.register')).toEqual(scope({ own: true }));
    expect(scopeOf(sale, 'customer.clinical.view')).toEqual(scope({ assigned: true }));
  });
});

describe('narrowScope: the branch selector only narrows', () => {
  it.each<[string, Scope, string, Scope | undefined]>([
    ['all to the selected branch', ALL, B, scope({ branchIds: [B] })],
    [
      'a branch list to the selected one',
      scope({ branchIds: [A, B] }),
      B,
      scope({ branchIds: [B] }),
    ],
    ['a branch outside the list is dropped', scope({ branchIds: [A] }), B, undefined],
    [
      'assigned and own stay',
      scope({ branchIds: [A], assigned: true, own: true }),
      B,
      scope({ assigned: true, own: true }),
    ],
  ])('%s', (_, input, branch, expected) => {
    const narrowed = narrowScope(input, branch);
    expect(narrowed).toEqual(expected);
    if (narrowed === undefined) return;
    // Never wider: every part of the result is in the input.
    expect(narrowed.all).toBe(false);
    for (const id of narrowed.branchIds)
      expect(input.all || input.branchIds.includes(id)).toBe(true);
    expect(!narrowed.assigned || input.assigned).toBe(true);
    expect(!narrowed.own || input.own).toBe(true);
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
