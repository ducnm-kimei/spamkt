import { describe, expect, it } from 'vitest';
import { customRoleGrantSchema } from './permissions.ts';
import { type EffectivePermissions, effectivePermissionsOf, type Scope } from './rbac.ts';
import {
  canAssign,
  canGrantRole,
  coversAt,
  type EscalationVerdict,
  isNotWeakerThan,
  type RoleGrants,
  sendWithinView,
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
/** A custom clone predating the system-role chat.queue backfill (system-only grants never copy). */
const managerWithoutQueue = user([
  A,
  custom(
    Object.entries(SYSTEM_ROLE_TEMPLATES.manager.grants)
      .filter(([permission]) => permission !== 'chat.queue' && permission !== 'channel.connect')
      .map(([permission, scope]) => [permission, scope as string] as const),
  ),
]);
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
const saleGrants = sale.grants.map((g) => [g.permission, g.scope] as const);
/** role.manage at A, no user.manage: may edit roles used at A. */
const roleManagerA = user([
  A,
  custom([
    ['role.manage', 'branch'],
    ['chat.view', 'branch'],
  ]),
]);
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
    [
      string,
      Scope | undefined,
      'own' | 'assigned' | 'branch' | 'all',
      string | null | undefined,
      boolean,
    ]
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
    // assigned/own are relative to the user (§4.2): where they are granted does not matter.
    ['assigned by a branch elsewhere', s({ branchIds: [B] }), 'assigned', C, true],
    ['assigned chain-wide by a branch', s({ branchIds: [B] }), 'assigned', null, true],
    ['own chain-wide by a branch', s({ branchIds: [A] }), 'own', null, true],
    ['assigned for a new role by a branch', s({ branchIds: [A] }), 'assigned', undefined, true],
    ['branch for a new role by any branch', s({ branchIds: [C] }), 'branch', undefined, true],
    ['branch for a new role not by assigned', s({ assigned: true }), 'branch', undefined, false],
  ])('%s', (_, actor, scope, location, expected) => {
    expect(coversAt(actor, scope, location)).toBe(expected);
  });
});

describe('canAssign: giving a role to a staff member at a location', () => {
  const plain = { isOwner: false };
  it.each<[string, EffectivePermissions, RoleGrants, string | null, boolean, EscalationVerdict]>([
    ['manager assigns sale at own branch', managerA, sale, A, false, ok],
    [
      'a custom manager without chat.queue can assign Sale through chat.view',
      managerWithoutQueue,
      sale,
      A,
      false,
      ok,
    ],
    [
      'manager assigns a custom role with channel.view branch at own branch',
      managerA,
      custom([['channel.view', 'branch']]),
      A,
      false,
      ok,
    ],
    [
      'manager cannot assign channel.view at all',
      managerA,
      custom([['channel.view', 'all']]),
      A,
      false,
      refused('ROLE_ESCALATION'),
    ],
    // S1-14h: the manager holds shift.register (own), so the technician role is no escalation.
    [
      'owner assigns technician chain-wide (shift.register is outside its template)',
      owner,
      system('technician'),
      null,
      false,
      ok,
    ],
    ['manager assigns technician at own branch', managerA, system('technician'), A, false, ok],
    [
      // S15-06a: the manager holds customer.view at all; chat.view / chat.send all still exceed it.
      'manager assigns doctor at own branch (chat.view all)',
      managerA,
      system('doctor'),
      A,
      false,
      refused('ROLE_ESCALATION'),
    ],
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
      'doctor template (chat.view all) is above a branch manager',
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
      A,
      false,
      refused('OWNER_TARGET'),
    ],
    [
      'an out-of-scope owner target is just out of scope (never reveals the owner)',
      managerA,
      sale,
      B,
      true,
      refused('OUTSIDE_SCOPE'),
    ],
    [
      'owner-only grants in a custom role are refused',
      owner,
      custom([['channel.connect', 'all']]),
      A,
      false,
      refused('OWNER_ONLY'),
    ],
    [
      'audit.view at branch is not grantable yet',
      owner,
      custom([['audit.view', 'branch']]),
      A,
      false,
      refused('INVALID_GRANT'),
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
    ['owner creates customer.package all', owner, create, [['customer.package', 'all']], ok],
    // S15-06a (ADR 0003 M6 / A12): the manager holds customer.package at all.
    ['manager creates customer.package all', managerA, create, [['customer.package', 'all']], ok],
    // S19-01 (T5): the manager holds both billing permissions at all.
    ['manager creates customer.order all', managerA, create, [['customer.order', 'all']], ok],
    ['manager creates customer.payment all', managerA, create, [['customer.payment', 'all']], ok],
    [
      'Sale assigned cannot create customer.payment branch even with role.manage',
      user([A, custom([...saleGrants, ['role.manage', 'branch']])]),
      create,
      [['customer.payment', 'branch']],
      refused('ROLE_ESCALATION'),
    ],
    [
      'doctor without customer.order cannot grant it even with role.manage',
      user([
        A,
        custom([
          ...system('doctor').grants.map((g) => [g.permission, g.scope] as const),
          ['role.manage', 'branch'],
        ]),
      ]),
      create,
      [['customer.order', 'assigned']],
      refused('ROLE_ESCALATION'),
    ],
    [
      'manager cannot create customer.import all (off for the manager)',
      managerA,
      create,
      [['customer.import', 'all']],
      refused('ROLE_ESCALATION'),
    ],
    [
      'Sale assigned cannot create customer.package branch even with role.manage',
      user([A, custom([...saleGrants, ['role.manage', 'branch']])]),
      create,
      [['customer.package', 'branch']],
      refused('ROLE_ESCALATION'),
    ],
    [
      'doctor without customer.package cannot grant it even with role.manage',
      user([
        A,
        custom([
          ...system('doctor').grants.map((g) => [g.permission, g.scope] as const),
          ['role.manage', 'branch'],
        ]),
      ]),
      create,
      [['customer.package', 'assigned']],
      refused('ROLE_ESCALATION'),
    ],
    ['owner creates any non-owner-only role', owner, create, [['customer.export', 'all']], ok],
    ['manager creates a branch role', managerA, create, [['chat.view', 'branch']], ok],
    ['manager creates chat.queue branch', managerA, create, [['chat.queue', 'branch']], ok],
    [
      'manager cannot create chat.queue all',
      managerA,
      create,
      [['chat.queue', 'all']],
      refused('ROLE_ESCALATION'),
    ],
    [
      'manager cannot create channel.view all',
      managerA,
      create,
      [['channel.view', 'all']],
      refused('ROLE_ESCALATION'),
    ],
    ['owner creates channel.view all', owner, create, [['channel.view', 'all']], ok],
    [
      'owner cannot create chat.queue assigned',
      owner,
      create,
      [['chat.queue', 'assigned']],
      refused('INVALID_GRANT'),
    ],
    [
      'owner cannot create channel.view own',
      owner,
      create,
      [['channel.view', 'own']],
      refused('INVALID_GRANT'),
    ],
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
      [['customer.export', 'branch']],
      refused('ROLE_ESCALATION'),
    ],
    [
      'a branch manager creates a Sale-style role (assigned/own grants)',
      managerA,
      create,
      saleGrants,
      ok,
    ],
    [
      'audit.view at branch is not grantable yet, even by the owner',
      owner,
      create,
      [['audit.view', 'branch']],
      refused('INVALID_GRANT'),
    ],
    [
      'editing a role in use needs role.manage there, not user.manage',
      roleManagerA,
      change(A),
      [['chat.view', 'branch']],
      ok,
    ],
    [
      'role.manage must cover every location of the role',
      roleManagerA,
      change(A, B),
      [['chat.view', 'branch']],
      refused('OUTSIDE_SCOPE'),
    ],
    [
      'repeated locations are checked once',
      managerA,
      change(A, A, A),
      [['chat.view', 'assigned']],
      ok,
    ],
    [
      'an in-use change above the actor at one location',
      managerAB,
      change(A, B),
      [['customer.export', 'branch']],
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
  it.each<[string, EffectivePermissions, EffectivePermissions, boolean]>([
    ['owner vs manager', owner, managerA, true],
    ['manager vs owner', managerAB, owner, false],
    ['owner vs owner', owner, owner, true],
    ['manager vs sale at the same branch', managerA, user([A, sale]), true],
    ['manager at A vs sale at B (shift.view at B)', managerA, user([B, sale]), false],
    ['manager vs doctor (chat.view all)', managerA, user([A, system('doctor')]), false],
    ['manager at A+B vs manager at A', managerAB, managerA, true],
    ['manager at A vs manager at A+B', managerA, managerAB, false],
    ['anyone vs a user with nothing', user([A, system('sale')]), user(), true],
  ])('%s', (_, actor, target, expected) => {
    expect(isNotWeakerThan(actor, target)).toBe(expected);
  });
});

describe('chat.queue is implied only by held chat.view with sufficient coverage', () => {
  const actor = (view: string | null, queue = false): EffectivePermissions =>
    user([
      A,
      custom([
        ['user.manage', 'all'],
        ['role.manage', 'all'],
        ...(view === null ? [] : ([['chat.view', view]] as Grant[])),
        ...(queue ? ([['chat.queue', 'branch']] as Grant[]) : []),
      ]),
    ]);
  const queue = custom([['chat.queue', 'branch']]);
  it.each<[string, EffectivePermissions, RoleGrants, string | null, boolean]>([
    ['branch view covers queue at A', actor('branch'), queue, A, true],
    ['branch view cannot cover queue at B', actor('branch'), queue, B, false],
    ['branch view cannot cover chain-wide queue', actor('branch'), queue, null, false],
    ['all view covers queue at B', actor('all'), queue, B, true],
    ['all view covers all queue', actor('all'), custom([['chat.queue', 'all']]), A, true],
    [
      'branch view cannot cover all queue',
      actor('branch'),
      custom([['chat.queue', 'all']]),
      A,
      false,
    ],
    ['assigned view cannot cover queue', actor('assigned'), queue, A, false],
    ['no view cannot cover queue', actor(null), queue, A, false],
    ['queue does not imply view', actor(null, true), custom([['chat.view', 'branch']]), A, false],
  ])('%s', (_, held, role, location, expected) => {
    expect(canAssign(held, { role, location, target: { isOwner: false } })).toEqual(
      expected ? ok : refused('ROLE_ESCALATION'),
    );
    expect(isNotWeakerThan(held, user([location, role]))).toBe(expected);
  });

  it.each<[string, EffectivePermissions, EscalationVerdict]>([
    ['branch view creates queue role', actor('branch'), ok],
    ['assigned view cannot create queue role', actor('assigned'), refused('ROLE_ESCALATION')],
    ['no view cannot create queue role', actor(null), refused('ROLE_ESCALATION')],
  ])('%s', (_, held, expected) => {
    expect(canGrantRole(held, { current: null, next: queue.grants, locations: [] })).toEqual(
      expected,
    );
  });

  it.each<[string, EffectivePermissions, boolean]>([
    ['custom manager can manage Sale at A', user([A, sale]), true],
    ['custom manager cannot manage Sale at B', user([B, sale]), false],
  ])('%s', (_, target, expected) => {
    expect(isNotWeakerThan(managerWithoutQueue, target)).toBe(expected);
  });
});

describe('chat.send within chat.view on a custom role (owner decision 05/11, option A)', () => {
  const VIEW_SEND: [string, readonly Grant[], boolean][] = [
    [
      'send all + view all',
      [
        ['chat.send', 'all'],
        ['chat.view', 'all'],
      ],
      true,
    ],
    [
      // Coverage, not rank: assigned reaches conversations assigned at ANY branch.
      'send assigned + view branch',
      [
        ['chat.send', 'assigned'],
        ['chat.view', 'branch'],
      ],
      false,
    ],
    [
      'send assigned + view assigned',
      [
        ['chat.send', 'assigned'],
        ['chat.view', 'assigned'],
      ],
      true,
    ],
    [
      'send assigned + view all',
      [
        ['chat.send', 'assigned'],
        ['chat.view', 'all'],
      ],
      true,
    ],
    [
      'send branch + view all',
      [
        ['chat.send', 'branch'],
        ['chat.view', 'all'],
      ],
      true,
    ],
    [
      'send branch + view branch',
      [
        ['chat.view', 'branch'],
        ['chat.send', 'branch'],
      ],
      true,
    ],
    [
      'send branch + view assigned',
      [
        ['chat.send', 'branch'],
        ['chat.view', 'assigned'],
      ],
      false,
    ],
    [
      'send all + view branch',
      [
        ['chat.view', 'branch'],
        ['chat.send', 'all'],
      ],
      false,
    ],
    ['send own (no chat.view)', [['chat.send', 'own']], false],
    ['send assigned without chat.view', [['chat.send', 'assigned']], false],
    [
      'send branch + only chat.queue',
      [
        ['chat.send', 'branch'],
        ['chat.queue', 'branch'],
      ],
      false,
    ],
    ['view alone', [['chat.view', 'assigned']], true],
  ];
  const grantsOf = (grants: readonly Grant[]) =>
    grants.map(([permission, scope]) => ({ permission, scope }));
  // The owner actor too: the rule is about the role, not about who grants it.
  it.each(VIEW_SEND)('canGrantRole, owner actor: %s', (_, grants, valid) => {
    expect(canGrantRole(owner, { current: null, next: grantsOf(grants), locations: [] })).toEqual(
      valid ? ok : refused('INVALID_GRANT'),
    );
  });
  it.each(VIEW_SEND)('canGrantRole, editing a role in use: %s', (_, grants, valid) => {
    expect(
      canGrantRole(owner, { current: { systemKey: null }, next: grantsOf(grants), locations: [A] }),
    ).toEqual(valid ? ok : refused('INVALID_GRANT'));
  });
  it.each(VIEW_SEND)('canAssign a custom role: %s', (_, grants, valid) => {
    expect(
      canAssign(owner, { role: custom(grants), location: A, target: { isOwner: false } }),
    ).toEqual(valid ? ok : refused('INVALID_GRANT'));
  });

  it('a partial list (an edit delta or one editor cell) skips the whole-role rule', () => {
    const next = grantsOf([['chat.send', 'branch']]);
    expect(canGrantRole(managerA, { current: null, next, locations: [], partial: true })).toEqual(
      ok,
    );
    expect(
      canAssign(managerA, {
        role: { systemKey: null, grants: next },
        location: A,
        target: { isOwner: false },
        partial: true,
      }),
    ).toEqual(ok);
    // Escalation is still judged on a partial list.
    expect(
      canGrantRole(managerA, {
        current: null,
        next: grantsOf([['chat.send', 'all']]),
        locations: [],
        partial: true,
      }),
    ).toEqual(refused('ROLE_ESCALATION'));
  });

  it('every system template satisfies it, and system roles are not judged by it', () => {
    for (const key of Object.keys(SYSTEM_ROLE_TEMPLATES) as SystemRoleKey[]) {
      const role = system(key);
      expect(sendWithinView(role.grants as Parameters<typeof sendWithinView>[0])).toBe(true);
      expect(canAssign(owner, { role, location: null, target: { isOwner: false } })).toEqual(ok);
    }
    // A system role is skipped even with grants that would break it as a custom role.
    const odd: RoleGrants = { systemKey: 'sale', grants: grantsOf([['chat.send', 'all']]) };
    expect(canAssign(owner, { role: odd, location: A, target: { isOwner: false } })).toEqual(ok);
    expect(
      canAssign(owner, { role: system('owner'), location: null, target: { isOwner: true } }),
    ).toEqual(ok);
  });

  it('existing escalation verdicts are unchanged by it', () => {
    // A branch manager may still create a Sale-style role (chat.send assigned, chat.view assigned).
    expect(
      canGrantRole(managerA, { current: null, next: grantsOf(saleGrants), locations: [] }),
    ).toEqual(ok);
    // ...but not a valid pair above their scope.
    expect(
      canGrantRole(managerA, {
        current: null,
        next: grantsOf([
          ['chat.view', 'all'],
          ['chat.send', 'all'],
        ]),
        locations: [],
      }),
    ).toEqual(refused('ROLE_ESCALATION'));
  });
});

describe('chat.recalled.view: sensitive, delegated by ordinary escalation rules (Q-10, S3-09a)', () => {
  const managerB = user([B, system('manager')]);
  const recalled = (scope: string) => custom([['chat.recalled.view', scope]]);
  /** Manages users and roles chain-wide and holds chat.view, but not chat.recalled.view. */
  const viewer = (view: string) =>
    user([
      B,
      custom([
        ['user.manage', 'all'],
        ['role.manage', 'all'],
        ['chat.view', view],
      ]),
    ]);
  /** Manages users chain-wide, holds chat.recalled.view at B only. */
  const recalledAtB = user([
    B,
    custom([
      ['user.manage', 'all'],
      ['role.manage', 'all'],
      ['chat.view', 'all'],
      ['chat.recalled.view', 'branch'],
    ]),
  ]);
  /** A Sale clone that may manage users and roles at B. */
  const saleManager = user([
    B,
    custom([...saleGrants, ['user.manage', 'branch'], ['role.manage', 'branch']]),
  ]);

  it.each<[string, EffectivePermissions, readonly Grant[], EscalationVerdict]>([
    ['Quản lý creates chat.recalled.view branch', managerB, [['chat.recalled.view', 'branch']], ok],
    [
      'Quản lý cannot create chat.recalled.view all',
      managerB,
      [['chat.recalled.view', 'all']],
      refused('ROLE_ESCALATION'),
    ],
    ['the owner creates chat.recalled.view all', owner, [['chat.recalled.view', 'all']], ok],
    [
      'nobody creates chat.recalled.view assigned',
      owner,
      [['chat.recalled.view', 'assigned']],
      refused('INVALID_GRANT'),
    ],
    [
      'Sale cannot grant it',
      saleManager,
      [['chat.recalled.view', 'branch']],
      refused('ROLE_ESCALATION'),
    ],
    [
      'chat.view all does not imply it (unlike chat.queue)',
      viewer('all'),
      [['chat.recalled.view', 'branch']],
      refused('ROLE_ESCALATION'),
    ],
  ])('canGrantRole: %s', (_, actor, grants, expected) => {
    expect(
      canGrantRole(actor, {
        current: null,
        next: grants.map(([permission, scope]) => ({ permission, scope })),
        locations: [],
      }),
    ).toEqual(expected);
  });

  it.each<[string, EffectivePermissions, RoleGrants, string | null, EscalationVerdict]>([
    ['Quản lý assigns it at its own branch', managerB, recalled('branch'), B, ok],
    [
      'Quản lý cannot assign it at another branch',
      managerB,
      recalled('branch'),
      C,
      refused('OUTSIDE_SCOPE'),
    ],
    [
      'Quản lý cannot assign it chain-wide',
      managerB,
      recalled('branch'),
      null,
      refused('OUTSIDE_SCOPE'),
    ],
    [
      'chain-wide user.manage with chat.recalled.view at B cannot assign it at C',
      recalledAtB,
      recalled('branch'),
      C,
      refused('ROLE_ESCALATION'),
    ],
    [
      'chain-wide user.manage with chat.recalled.view at B assigns it at B',
      recalledAtB,
      recalled('branch'),
      B,
      ok,
    ],
    ['the owner assigns it anywhere', owner, recalled('all'), null, ok],
    ['Sale cannot assign it', saleManager, recalled('branch'), B, refused('ROLE_ESCALATION')],
    [
      'chat.view branch does not imply it',
      viewer('branch'),
      recalled('branch'),
      B,
      refused('ROLE_ESCALATION'),
    ],
    [
      'chat.view all does not imply it',
      viewer('all'),
      recalled('branch'),
      B,
      refused('ROLE_ESCALATION'),
    ],
  ])('canAssign: %s', (_, actor, role, location, expected) => {
    expect(canAssign(actor, { role, location, target: { isOwner: false } })).toEqual(expected);
  });
});

describe('booking.settings: delegated by ordinary escalation rules (Q-40 (1a), S4-05a)', () => {
  const managerB = user([B, system('manager')]);
  const booking = (scope: string) => custom([['booking.settings', scope]]);
  /** Manages users and roles chain-wide, but does not hold booking.settings. */
  const noBooking = user([
    B,
    custom([
      ['user.manage', 'all'],
      ['role.manage', 'all'],
      ['appointment.approve', 'all'],
    ]),
  ]);
  /** A Sale clone that may manage users and roles at B. */
  const saleManager = user([
    B,
    custom([...saleGrants, ['user.manage', 'branch'], ['role.manage', 'branch']]),
  ]);

  it.each<[string, EffectivePermissions, readonly Grant[], EscalationVerdict]>([
    ['Quản lý creates booking.settings branch', managerB, [['booking.settings', 'branch']], ok],
    [
      'Quản lý cannot create booking.settings all',
      managerB,
      [['booking.settings', 'all']],
      refused('ROLE_ESCALATION'),
    ],
    ['the owner creates booking.settings all', owner, [['booking.settings', 'all']], ok],
    [
      'nobody creates booking.settings own',
      owner,
      [['booking.settings', 'own']],
      refused('INVALID_GRANT'),
    ],
    [
      'nobody creates booking.settings assigned',
      owner,
      [['booking.settings', 'assigned']],
      refused('INVALID_GRANT'),
    ],
    [
      'a role manager without booking.settings cannot grant it',
      noBooking,
      [['booking.settings', 'branch']],
      refused('ROLE_ESCALATION'),
    ],
    [
      'Sale cannot grant it',
      saleManager,
      [['booking.settings', 'branch']],
      refused('ROLE_ESCALATION'),
    ],
  ])('canGrantRole: %s', (_, actor, grants, expected) => {
    expect(
      canGrantRole(actor, {
        current: null,
        next: grants.map(([permission, scope]) => ({ permission, scope })),
        locations: [],
      }),
    ).toEqual(expected);
  });

  it.each<[string, EffectivePermissions, RoleGrants, string | null, EscalationVerdict]>([
    ['Quản lý assigns it at its own branch', managerB, booking('branch'), B, ok],
    [
      'Quản lý cannot assign it at another branch',
      managerB,
      booking('branch'),
      C,
      refused('OUTSIDE_SCOPE'),
    ],
    ['the owner assigns it anywhere', owner, booking('all'), null, ok],
    [
      'a role manager without booking.settings cannot assign it',
      noBooking,
      booking('branch'),
      B,
      refused('ROLE_ESCALATION'),
    ],
  ])('canAssign: %s', (_, actor, role, location, expected) => {
    expect(canAssign(actor, { role, location, target: { isOwner: false } })).toEqual(expected);
  });
});

describe('inventory.manage: delegated by ordinary escalation rules (Q-71 (a), S8-02a)', () => {
  const managerB = user([B, system('manager')]);
  const inventory = (scope: string) => custom([['inventory.manage', scope]]);
  const manage: Grant[] = [
    ['user.manage', 'all'],
    ['role.manage', 'all'],
    ['appointment.approve', 'all'],
  ];
  const noInventory = user([B, custom(manage)]);
  const inventoryRole = custom([...manage, ['inventory.manage', 'branch']]);
  const revoked = user([
    B,
    {
      ...inventoryRole,
      grants: inventoryRole.grants.filter((grant) => grant.permission !== 'inventory.manage'),
    },
  ]);
  /** A Sale clone that may manage users and roles at B. */
  const saleManager = user([
    B,
    custom([...saleGrants, ['user.manage', 'branch'], ['role.manage', 'branch']]),
  ]);

  it.each<[string, EffectivePermissions, readonly Grant[], EscalationVerdict]>([
    ['Quản lý creates inventory.manage branch', managerB, [['inventory.manage', 'branch']], ok],
    [
      'Quản lý cannot create inventory.manage all',
      managerB,
      [['inventory.manage', 'all']],
      refused('ROLE_ESCALATION'),
    ],
    ['the owner creates inventory.manage all', owner, [['inventory.manage', 'all']], ok],
    [
      'nobody creates inventory.manage own',
      owner,
      [['inventory.manage', 'own']],
      refused('INVALID_GRANT'),
    ],
    [
      'nobody creates inventory.manage assigned',
      owner,
      [['inventory.manage', 'assigned']],
      refused('INVALID_GRANT'),
    ],
    [
      'a role manager without inventory.manage cannot grant it',
      noInventory,
      [['inventory.manage', 'branch']],
      refused('ROLE_ESCALATION'),
    ],
    [
      'Sale cannot grant it',
      saleManager,
      [['inventory.manage', 'branch']],
      refused('ROLE_ESCALATION'),
    ],
    [
      'a user whose custom role just lost inventory.manage cannot grant it',
      revoked,
      [['inventory.manage', 'branch']],
      refused('ROLE_ESCALATION'),
    ],
  ])('canGrantRole: %s', (_, actor, grants, expected) => {
    expect(
      canGrantRole(actor, {
        current: null,
        next: grants.map(([permission, scope]) => ({ permission, scope })),
        locations: [],
      }),
    ).toEqual(expected);
  });

  it.each<[string, EffectivePermissions, RoleGrants, string | null, EscalationVerdict]>([
    ['Quản lý assigns it at its own branch', managerB, inventory('branch'), B, ok],
    [
      'Quản lý cannot assign it at another branch',
      managerB,
      inventory('branch'),
      C,
      refused('OUTSIDE_SCOPE'),
    ],
    ['Quản lý cannot assign all', managerB, inventory('all'), null, refused('OUTSIDE_SCOPE')],
    ['the owner assigns it anywhere', owner, inventory('all'), null, ok],
    [
      'a role manager without inventory.manage cannot assign it',
      noInventory,
      inventory('branch'),
      B,
      refused('ROLE_ESCALATION'),
    ],
  ])('canAssign: %s', (_, actor, role, location, expected) => {
    expect(canAssign(actor, { role, location, target: { isOwner: false } })).toEqual(expected);
  });
});

describe('customer.import: sensitive and delegated only within held scope (Q-66 (4a), S7-02c)', () => {
  const managerB = user([B, system('manager')]);
  const importer = (scope: string) => custom([['customer.import', scope]]);
  const manage: Grant[] = [
    ['user.manage', 'all'],
    ['role.manage', 'all'],
    ['customer.view', 'all'],
    ['customer.edit', 'all'],
  ];
  const noImport = user([B, custom(manage)]);
  const importRole = custom([...manage, ['customer.import', 'branch']]);
  const importAtB = user([B, importRole]);
  const revoked = user([
    B,
    {
      ...importRole,
      grants: importRole.grants.filter((grant) => grant.permission !== 'customer.import'),
    },
  ]);

  it.each<[string, EffectivePermissions, string, EscalationVerdict]>([
    ['owner creates all', owner, 'all', ok],
    ['owner creates branch', owner, 'branch', ok],
    ['default manager cannot grant import', managerB, 'branch', refused('ROLE_ESCALATION')],
    [
      'user/role.manage and customer.view/edit do not imply import',
      noImport,
      'branch',
      refused('ROLE_ESCALATION'),
    ],
    ['branch importer creates branch', importAtB, 'branch', ok],
    ['branch importer cannot grant all to itself', importAtB, 'all', refused('ROLE_ESCALATION')],
    ['revoked importer cannot create branch', revoked, 'branch', refused('ROLE_ESCALATION')],
  ])('canGrantRole: %s', (_, actor, scope, expected) => {
    expect(
      canGrantRole(actor, { current: null, next: importer(scope).grants, locations: [] }),
    ).toEqual(expected);
  });

  it.each<[string, EffectivePermissions, string, EscalationVerdict]>([
    ['branch importer assigns at B', importAtB, B, ok],
    [
      'branch importer cannot assign at C despite user.manage all',
      importAtB,
      C,
      refused('ROLE_ESCALATION'),
    ],
    [
      'default manager cannot assign outside its managing scope',
      managerB,
      C,
      refused('OUTSIDE_SCOPE'),
    ],
    ['revoked importer cannot assign at B', revoked, B, refused('ROLE_ESCALATION')],
  ])('canAssign: %s', (_, actor, location, expected) => {
    expect(
      canAssign(actor, { role: importer('branch'), location, target: { isOwner: false } }),
    ).toEqual(expected);
  });

  it.each(['assigned', 'own'])('rejects scope %s in the schema for every actor', (scope) => {
    expect(customRoleGrantSchema.safeParse({ permission: 'customer.import', scope }).success).toBe(
      false,
    );
    for (const actor of [owner, managerB, noImport, importAtB, revoked]) {
      expect(
        canGrantRole(actor, { current: null, next: importer(scope).grants, locations: [] }),
      ).toEqual(refused('INVALID_GRANT'));
    }
  });
});

describe('system-only permissions (ADR 0003 M9): system roles may hold them, custom roles never', () => {
  const connect: Grant = ['channel.connect', 'all'];
  /** The Quản lý system role: its template holds channel.connect at branch (S15-03c). */
  const managerWithConnect = system('manager');
  /** A manager at A (the default template, so channel.connect at A). */
  const connectingManagerA = managerA;
  /** user.manage everywhere, no channel.connect. */
  const userManagerAll = user([null, custom([['user.manage', 'all']])]);

  it('the Quản lý template holds channel.connect at branch', () => {
    expect(SYSTEM_ROLE_TEMPLATES.manager.grants['channel.connect']).toBe('branch');
  });

  it.each<[string, EffectivePermissions, RoleGrants, string, EscalationVerdict]>([
    ['the owner assigns a manager role holding it', owner, managerWithConnect, A, ok],
    [
      'a manager holding it assigns it at its branch',
      connectingManagerA,
      managerWithConnect,
      A,
      ok,
    ],
    [
      'a manager holding it cannot assign it at another branch',
      connectingManagerA,
      managerWithConnect,
      C,
      refused('OUTSIDE_SCOPE'),
    ],
    [
      'an actor without it cannot assign a system role holding it',
      userManagerAll,
      managerWithConnect,
      A,
      refused('ROLE_ESCALATION'),
    ],
    [
      'the owner cannot assign a custom role holding it',
      owner,
      custom([connect]),
      A,
      refused('OWNER_ONLY'),
    ],
    [
      'the owner cannot assign a custom role holding it at branch',
      owner,
      custom([['channel.connect', 'branch']]),
      A,
      refused('OWNER_ONLY'),
    ],
  ])('canAssign: %s', (_, actor, role, location, expected) => {
    expect(canAssign(actor, { role, location, target: { isOwner: false } })).toEqual(expected);
  });

  it.each<[string, EffectivePermissions, Grant]>([
    ['the owner, at all', owner, connect],
    ['the owner, at branch', owner, ['channel.connect', 'branch']],
    ['a manager holding it at branch', connectingManagerA, ['channel.connect', 'branch']],
  ])('a custom role holding it cannot be created by %s', (_, actor, grant) => {
    expect(
      canGrantRole(actor, { current: null, next: custom([grant]).grants, locations: [] }),
    ).toEqual(refused('OWNER_ONLY'));
  });
});
