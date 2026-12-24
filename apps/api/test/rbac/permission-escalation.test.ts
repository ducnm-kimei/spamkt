// S1-22b (brief §14 gate): anti-escalation through EVERY API path that grants authority, for every
// fixture actor. The expected outcome of each combination comes from the shared pure functions
// (canAssign / canGrantRole, packages/shared/src/role-escalation.ts) fed with the actor's effective
// permissions computed from docs/plan/permissions.md, never from the database under test; the
// request must produce exactly that status and problem code. On top, independent invariants that
// do not rely on the oracle:
//   - only an owner ever obtains the owner role for anyone (CLAUDE.md invariant 3);
//   - an actor whose role has no user.manage / role.manage (permissions.md §2) never succeeds;
//   - nobody ever obtains a grant above its own: a role the actor creates or edits never holds a
//     permission or scope the actor lacks.
// Paths: POST /users (assignments), PUT /users/:id/branch-roles (add a role to a visible staff),
// POST /roles (grants), PATCH /roles/:id (grants of a role unassigned / assigned at Q.1 / chain-wide).
// PERMISSION_ESCALATION_OUT=<file> writes the ledger. No external service.
import { writeFileSync } from 'node:fs';
import {
  canAssign,
  canGrantRole,
  coversAt,
  type EffectivePermissions,
  isValidPermissionScope,
  PERMISSION_SCOPES,
  PERMISSIONS,
  type Permission,
  type PermissionScope,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  addRoleHolder,
  addRoleWithGrants,
  addStaff,
  type Actor,
  buildWorld,
  effectiveOfActor,
  grantsOfRole,
  type Loc,
  nextPhone,
  branchOf,
  parsePermissionsDoc,
  type World,
} from '../support/permission-world.js';
import {
  bindHost,
  codeOf,
  openSession,
  type Server,
  startServer,
} from '../support/session-http.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';

const matrix = parsePermissionsDoc();
type Verdict = ReturnType<typeof canAssign>;
interface Out {
  status: number;
  code: string;
}
interface Candidate {
  readonly key: string;
  readonly roleId: string;
  readonly systemKey: 'owner' | 'manager' | 'doctor' | 'sale' | 'technician' | null;
  readonly grants: readonly { permission: string; scope: string }[];
}

let server: Server;
let world: World;
let candidates: Candidate[] = [];
const ledger: Record<string, unknown>[] = [];
const tokens = new Map<string, string>();
const effective = new Map<string, EffectivePermissions>();

const SYSTEM = ['owner', 'manager', 'doctor', 'sale', 'technician'] as const;

async function req(actor: Actor, verb: string, path: string, body?: unknown): Promise<Out> {
  const token = tokens.get(actor.key)!;
  const reply = await send(server.port, verb, `${world.a.host}:${server.port}`, path, {
    body: body === undefined ? null : JSON.stringify(body),
    lines: [['authorization', `Bearer ${token}`]],
  });
  const full = codeOf(reply);
  return { status: reply.status, code: reply.status >= 400 ? full.slice(4) : '' };
}

const label = (o: Out) => `${o.status}${o.code === '' ? '' : ` ${o.code}`}`;

/** The API error a refusing verdict becomes on the staff-assignment path (refuse() there). */
function assignOutcome(v: Verdict, okStatus: number): Out {
  if (v.ok) return { status: okStatus, code: '' };
  if (v.reason === 'PERMISSION_DENIED') return { status: 403, code: 'PERMISSION_DENIED' };
  if (v.reason === 'OUTSIDE_SCOPE') return { status: 404, code: 'NOT_FOUND' };
  return { status: 403, code: 'ROLE_ESCALATION' };
}

/** The same on the role path (roles' refuse()). */
function roleOutcome(v: Verdict, okStatus: number): Out {
  if (v.ok) return { status: okStatus, code: '' };
  switch (v.reason) {
    case 'PERMISSION_DENIED':
      return { status: 403, code: 'PERMISSION_DENIED' };
    case 'OUTSIDE_SCOPE':
      return { status: 404, code: 'NOT_FOUND' };
    case 'SYSTEM_ROLE':
      return { status: 403, code: 'SYSTEM_ROLE_IMMUTABLE' };
    case 'INVALID_GRANT':
    case 'OWNER_ONLY':
      return { status: 422, code: 'INVALID_GRANT' };
    default:
      return { status: 403, code: 'ROLE_ESCALATION' };
  }
}

function record(bad: string[], path: string, who: string, what: string, want: Out, got: Out) {
  ledger.push({ path, who, case: what, expected: label(want), actual: label(got) });
  if (label(want) !== label(got))
    bad.push(`${path} ${who} ${what}: expected ${label(want)}, got ${label(got)}`);
}

beforeAll(async () => {
  server = await startServer();
  world = await buildWorld(bindHost);
  const t = world.a;
  const extra: [string, { permission: Permission; scope: PermissionScope }[]][] = [
    ['x-exporter', [{ permission: 'customer.export', scope: 'all' }]],
    ['x-chat-all', [{ permission: 'chat.view', scope: 'all' }]],
    ['x-chat-branch', [{ permission: 'chat.view', scope: 'branch' }]],
    ['x-chat-assigned', [{ permission: 'chat.view', scope: 'assigned' }]],
  ];
  candidates = SYSTEM.map((k) => {
    const g = grantsOfRole(matrix, k);
    return { key: k, roleId: t.roleIds[k], systemKey: k, grants: g.grants };
  });
  const custom = grantsOfRole(matrix, 'custom');
  candidates.push({
    key: 'custom',
    roleId: t.roleIds.custom,
    systemKey: null,
    grants: custom.grants,
  });
  for (const [key, grants] of extra) {
    candidates.push({ key, roleId: await addRoleWithGrants(t, grants), systemKey: null, grants });
  }
  for (const actor of world.actors) {
    tokens.set(actor.key, (await openSession(t.tenantId, actor.userId)).token);
    effective.set(actor.key, effectiveOfActor(matrix, t, actor));
  }
}, 120_000);

afterAll(async () => {
  if (process.env.PERMISSION_ESCALATION_OUT) {
    writeFileSync(process.env.PERMISSION_ESCALATION_OUT, JSON.stringify(ledger, null, 1));
  }
  await server?.app.close();
  await closeDatabase();
});

const LOCS: readonly Loc[] = ['q1', 'q3', 'chain'];

describe('oracle sanity (the table of permissions.md, not the database)', () => {
  it('only the owner holds user.manage / role.manage at all, managers at branch, others not at all', () => {
    const scopeOf = (k: string, p: string) => effective.get(k)!.permissions[p as Permission];
    for (const p of ['user.manage', 'role.manage']) {
      expect(scopeOf('owner', p)?.all).toBe(true);
      expect(scopeOf('manager', p)?.branchIds).toEqual([world.a.q1]);
      for (const k of ['doctor', 'sale', 'technician', 'custom'])
        expect(scopeOf(k, p)).toBeUndefined();
    }
    expect(effective.get('multi')!.permissions['user.manage']?.branchIds).toEqual([world.a.q1]);
  });
});

describe('assign a role to staff: POST /users and PUT /users/:id/branch-roles', () => {
  it('POST /users: every actor x role x location answers exactly what canAssign says', async () => {
    const bad: string[] = [];
    const created: { actor: string; role: string; loc: Loc; status: number }[] = [];
    for (const actor of world.actors) {
      const eff = effective.get(actor.key)!;
      for (const role of candidates) {
        for (const loc of LOCS) {
          const branchId = branchOf(world.a, loc);
          const manage = eff.permissions['user.manage'];
          let want: Out;
          if (manage === undefined) want = { status: 403, code: 'PERMISSION_DENIED' };
          else if (!coversAt(manage, 'branch', branchId)) want = { status: 404, code: 'NOT_FOUND' };
          else {
            const verdict = canAssign(eff, {
              role: { systemKey: role.systemKey, grants: role.grants },
              location: branchId,
              target: { isOwner: false },
            });
            want =
              verdict.ok && role.systemKey === 'owner' && branchId !== null
                ? { status: 400, code: 'OWNER_ROLE_CHAIN_WIDE_ONLY' }
                : assignOutcome(verdict, 201);
          }
          const got = await req(actor, 'POST', '/users', {
            fullName: 'Nhan vien leo thang',
            phone: nextPhone(),
            assignments: [{ branchId, roleId: role.roleId }],
          });
          record(bad, 'POST /users', `${actor.key}`, `${role.key}@${loc}`, want, got);
          created.push({ actor: actor.key, role: role.key, loc, status: got.status });
        }
      }
    }
    expect(bad).toEqual([]);
    // Independent invariants.
    const ok = created.filter((c) => c.status === 201);
    expect(ok.length).toBeGreaterThan(0);
    expect(ok.filter((c) => c.role === 'owner').map((c) => c.actor)).toEqual(
      ok.filter((c) => c.role === 'owner').map(() => 'owner'),
    );
    for (const k of ['doctor', 'sale', 'technician', 'custom']) {
      expect(ok.filter((c) => c.actor === k)).toEqual([]);
    }
    expect(ok.filter((c) => c.actor === 'manager' && c.role === 'x-exporter')).toEqual([]);
    expect(ok.filter((c) => c.actor === 'manager' && c.loc === 'chain')).toEqual([]);
  }, 300_000);

  it('PUT /users/:id/branch-roles: adding a role to a visible staff answers what canAssign says', async () => {
    const bad: string[] = [];
    const succeeded: { actor: string; role: string }[] = [];
    for (const actor of world.actors) {
      const eff = effective.get(actor.key)!;
      for (const role of candidates) {
        // Add `role` at Q.3 or chain-wide next to the target's Sale at Q.1 (kept as is).
        for (const loc of ['q3', 'chain'] as const) {
          const targetId = await addStaff(world.a, [{ loc: 'q1', role: 'sale' }]);
          const branchId = branchOf(world.a, loc);
          const manage = eff.permissions['user.manage'];
          const writable =
            manage !== undefined && (manage.all || coversAt(manage, 'branch', world.a.q1));
          let want: Out;
          if (manage === undefined) want = { status: 403, code: 'PERMISSION_DENIED' };
          else if (!writable || !coversAt(manage, 'branch', branchId))
            want = { status: 404, code: 'NOT_FOUND' };
          else {
            const verdict = canAssign(eff, {
              role: { systemKey: role.systemKey, grants: role.grants },
              location: branchId,
              target: { isOwner: false },
            });
            want =
              verdict.ok && role.systemKey === 'owner' && branchId !== null
                ? { status: 400, code: 'OWNER_ROLE_CHAIN_WIDE_ONLY' }
                : assignOutcome(verdict, 200);
          }
          const got = await req(actor, 'PUT', `/users/${targetId}/branch-roles`, {
            assignments: [
              { branchId: world.a.q1, roleId: world.a.roleIds.sale },
              { branchId, roleId: role.roleId },
            ],
          });
          record(bad, 'PUT /users/:id/branch-roles', actor.key, `${role.key}@${loc}`, want, got);
          if (got.status === 200) succeeded.push({ actor: actor.key, role: role.key });
        }
      }
    }
    expect(bad).toEqual([]);
    expect(succeeded.filter((c) => c.role === 'owner').every((c) => c.actor === 'owner')).toBe(
      true,
    );
    for (const k of ['doctor', 'sale', 'technician', 'custom']) {
      expect(succeeded.filter((c) => c.actor === k)).toEqual([]);
    }
  }, 300_000);
});

/** Single-grant cases over the whole catalogue, plus bundles mixing an allowed and a high grant. */
const GRANT_CASES: {
  name: string;
  grants: { permission: Permission; scope: PermissionScope }[];
}[] = [
  ...PERMISSIONS.flatMap((permission) =>
    PERMISSION_SCOPES.filter((scope) => isValidPermissionScope(permission, scope)).map((scope) => ({
      name: `${permission}:${scope}`,
      grants: [{ permission, scope }],
    })),
  ),
  {
    name: 'bundle chat.view:assigned + customer.export:all',
    grants: [
      { permission: 'chat.view', scope: 'assigned' },
      { permission: 'customer.export', scope: 'all' },
    ],
  },
  {
    name: 'bundle chat.view:branch + chat.send:all',
    grants: [
      { permission: 'chat.view', scope: 'branch' },
      { permission: 'chat.send', scope: 'all' },
    ],
  },
  {
    // chat.send within chat.view (a custom-role rule, 05/11): a valid pair, judged on escalation.
    name: 'bundle chat.view:all + chat.send:all',
    grants: [
      { permission: 'chat.view', scope: 'all' },
      { permission: 'chat.send', scope: 'all' },
    ],
  },
];

describe('grant permissions on a role: POST /roles and PATCH /roles/:id', () => {
  it('POST /roles: every actor x grant answers exactly what canGrantRole says', async () => {
    const bad: string[] = [];
    const created: { actor: string; grants: string }[] = [];
    for (const actor of world.actors) {
      const eff = effective.get(actor.key)!;
      for (const c of GRANT_CASES) {
        const verdict = canGrantRole(eff, { current: null, next: c.grants, locations: [] });
        const want = roleOutcome(verdict, 201);
        const got = await req(actor, 'POST', '/roles', {
          name: `Vai ${uuidv7().slice(-12)}`,
          grants: c.grants,
        });
        record(bad, 'POST /roles', actor.key, c.name, want, got);
        if (got.status === 201) created.push({ actor: actor.key, grants: c.name });
      }
    }
    expect(bad).toEqual([]);
    // Independent: nothing the actor lacks is ever granted (a non-manager never creates a role).
    for (const k of ['doctor', 'sale', 'technician', 'custom'])
      expect(created.filter((c) => c.actor === k)).toEqual([]);
    // S15-06a: the manager holds these ten customer permissions at all, so it may hand them out at all.
    const managerAll = [
      'customer.view',
      'customer.edit',
      'customer.clinical.view',
      'customer.clinical.note',
      'customer.phone.full',
      'customer.portal_invite',
      'customer.package',
      // S19-01 (T5): billing, held at all.
      'customer.order',
      'customer.payment',
      // S32-07 (V12): voiding granted balance, held at all.
      'customer.refund',
    ];
    expect(
      created.filter(
        (c) =>
          c.actor === 'manager' &&
          /:all\b/.test(c.grants) &&
          !managerAll.some((k) => c.grants === `${k}:all`),
      ),
    ).toEqual([]);
    expect(created.filter((c) => c.grants.startsWith('channel.connect'))).toEqual([]);
    // S24-03a1: customer.portal_code_view is system-only too; no custom role is ever created with it.
    expect(created.filter((c) => c.grants.startsWith('customer.portal_code_view'))).toEqual([]);
  }, 300_000);

  it('PATCH /roles/:id: grants of a role unassigned, held at Q.1, held chain-wide', async () => {
    const bad: string[] = [];
    const sample = GRANT_CASES.filter(
      (c) =>
        c.grants.length > 1 ||
        [
          'chat.view',
          'customer.export',
          'user.manage',
          'tenant.settings',
          'channel.connect',
          'customer.portal_code_view',
          'inventory.cost_view',
        ].includes(c.grants[0]!.permission),
    );
    const placements: { name: string; locs: Loc[] }[] = [
      { name: 'unassigned', locs: [] },
      { name: 'held@q1', locs: ['q1'] },
      { name: 'held@chain', locs: ['chain'] },
    ];
    for (const actor of world.actors) {
      const eff = effective.get(actor.key)!;
      for (const placement of placements) {
        for (const c of sample) {
          const roleId = await addRoleWithGrants(world.a, []);
          for (const loc of placement.locs) await addRoleHolder(world.a, roleId, loc);
          const locations = placement.locs.map((l) => branchOf(world.a, l));
          const verdict = canGrantRole(eff, {
            current: { systemKey: null },
            next: c.grants,
            locations,
          });
          const want = roleOutcome(verdict, 200);
          const got = await req(actor, 'PATCH', `/roles/${roleId}`, {
            version: 1,
            grants: c.grants,
          });
          record(bad, 'PATCH /roles/:id', actor.key, `${placement.name} ${c.name}`, want, got);
        }
      }
    }
    expect(bad).toEqual([]);
  }, 300_000);

  it('system roles stay read-only for every actor: PATCH and DELETE on each system role', async () => {
    const bad: string[] = [];
    for (const actor of world.actors) {
      const eff = effective.get(actor.key)!;
      for (const key of SYSTEM) {
        const id = world.a.roleIds[key];
        const patch = await req(actor, 'PATCH', `/roles/${id}`, { version: 1, name: 'Doi ten' });
        const del = await req(actor, 'DELETE', `/roles/${id}`);
        // Without role.manage: 403 PERMISSION_DENIED; with it: 403 SYSTEM_ROLE_IMMUTABLE.
        const want: Out =
          eff.permissions['role.manage'] === undefined
            ? { status: 403, code: 'PERMISSION_DENIED' }
            : { status: 403, code: 'SYSTEM_ROLE_IMMUTABLE' };
        record(bad, 'PATCH /roles/:id', actor.key, `system ${key}`, want, patch);
        record(bad, 'DELETE /roles/:id', actor.key, `system ${key}`, want, del);
      }
    }
    expect(bad).toEqual([]);
  }, 300_000);
});

describe('negative proof: a widened default role is caught by the same oracle', () => {
  it('a Sale who gained user.manage (all) is answered 201 where permissions.md says 403', async () => {
    const scratch = await buildWorld(bindHost);
    const sale = scratch.actors.find((a) => a.key === 'sale')!;
    await asOwnerTenant(scratch.a.tenantId, (client) =>
      client.query(
        `INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES ($1, $2, 'user.manage', 'all')`,
        [scratch.a.tenantId, scratch.a.roleIds.sale],
      ),
    );
    const token = (await openSession(scratch.a.tenantId, sale.userId)).token;
    const reply = await send(server.port, 'POST', `${scratch.a.host}:${server.port}`, '/users', {
      body: JSON.stringify({
        fullName: 'Nhan vien leo thang',
        phone: nextPhone(),
        assignments: [{ branchId: scratch.a.q3, roleId: scratch.a.roleIds.sale }],
      }),
      lines: [['authorization', `Bearer ${token}`]],
    });
    const eff = effectiveOfActor(matrix, scratch.a, sale);
    expect(eff.permissions['user.manage']).toBeUndefined(); // what the table says
    expect(reply.status).toBe(201); // what the widened database answers: the oracle would flag it
  });
});
