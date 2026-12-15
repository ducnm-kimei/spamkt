// PATCH /api/roles/:id (S1-14f) over HTTP: the four authorization cases, the anti-escalation table
// (grant the actor lacks, removal from a role held by a stronger user, hidden holder), optimistic
// version, concurrent same-version edits, system roles, name collision, tenant isolation, effect
// at the holders' next request with the permission cache down, audit content and the no-op edit.
import { roleSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  bindHost,
  codeOf,
  json,
  openSession,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const HOST = 'ru-a.spa.localhost';
type Who = Awaited<ReturnType<typeof signedIn>>;
type Grant = { permission: string; scope: string };
let server: Server;
let tid = '';
let b1 = '';
let b2 = '';
let owner: Who, manager: Who, sale: Who;
let sys: Awaited<ReturnType<typeof seedSystemRoles>>;
let foreignRoleId = '';

const patch = (id: string, body: unknown, token?: string) =>
  send(server.port, 'PATCH', `${HOST}:${server.port}`, `/roles/${id}`, {
    body: JSON.stringify(body),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const getRole = async (id: string) =>
  roleSchema.parse(
    json(
      (
        await send(server.port, 'GET', `${HOST}:${server.port}`, `/roles/${id}`, {
          lines: [['authorization', `Bearer ${owner.token}`]],
        })
      ).text,
    ),
  );
const auditOf = (id: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute(
      sql`SELECT action, actor_id AS "actorId", before, after FROM audit_logs WHERE object_id = ${id}`,
    );
    return r.rows as {
      action: string;
      actorId: string;
      before: unknown;
      after: Record<string, unknown>;
    }[];
  });

/** A custom role with grants, optionally held by users at locations. */
async function makeRole(name: string, grants: Grant[], holders: [string, string | null][] = []) {
  const id = uuidv7();
  await withTenant(tid, async (tx) => {
    await tx.insert(roles).values({ id, tenantId: tid, name });
    if (grants.length > 0) {
      await tx.insert(rolePermissions).values(
        grants.map((g) => ({
          tenantId: tid,
          roleId: id,
          permissionKey: g.permission,
          scope: g.scope as 'branch',
        })),
      );
    }
    for (const [userId, branchId] of holders) {
      await tx.insert(userBranchRoles).values({ tenantId: tid, userId, branchId, roleId: id });
    }
  });
  return id;
}
const view = (scope = 'branch'): Grant[] => [{ permission: 'customer.view', scope }];

beforeAll(async () => {
  tid = await createTestTenant('Spa role update A');
  const fid = await createTestTenant('Spa role update F');
  bindHost(HOST, tid);
  [owner, manager, sale] = (await Promise.all(
    ['Chu', 'Quan ly', 'Le tan'].map((n) => signedIn(tid, n)),
  )) as [Who, Who, Who];
  [b1, b2, foreignRoleId] = [uuidv7(), uuidv7(), uuidv7()];
  sys = await withTenant(tid, async (tx) => {
    const s = await seedSystemRoles(tx, tid);
    await tx.insert(branches).values([
      { id: b1, tenantId: tid, name: 'CS1' },
      { id: b2, tenantId: tid, name: 'CS2' },
    ]);
    await tx.insert(userBranchRoles).values([
      { tenantId: tid, userId: owner.userId, branchId: null, roleId: s.owner },
      { tenantId: tid, userId: manager.userId, branchId: b1, roleId: s.manager },
      { tenantId: tid, userId: sale.userId, branchId: b1, roleId: s.sale },
    ]);
    return s;
  });
  await withTenant(fid, async (tx) => {
    await tx.insert(roles).values({ id: foreignRoleId, tenantId: fid, name: 'Chi cua F' });
  });
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('PATCH /api/roles/:id', () => {
  it('four cases: 401, 403 without role.manage, 200 branch manager, 200 owner', async () => {
    const id = await makeRole('Four cases', view());
    const body = { version: 1, name: 'Four cases B' };
    expect(codeOf(await patch(id, body))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await patch(id, body, sale.token))).toBe('403 PERMISSION_DENIED');
    const mine = await patch(id, body, manager.token);
    expect([mine.status, mine.headers['cache-control']]).toEqual([200, 'no-store']);
    expect(roleSchema.parse(json(mine.text))).toMatchObject({ name: 'Four cases B', version: 2 });
    const all = await patch(id, { version: 2, grants: view('all') }, owner.token);
    expect(all.status).toBe(200);
    expect(codeOf(await patch(id, { version: 2, name: 'X' }, owner.token))).toBe(
      '409 VERSION_CONFLICT',
    );
  });

  it('anti-escalation table: nothing changes on a refusal', async () => {
    const unused = await makeRole('Esc unused', view());
    const strongUser = (await signedIn(tid, 'Strong')).userId;
    const exporter = await makeRole(
      'Esc exporter',
      [
        { permission: 'chat.view', scope: 'branch' },
        { permission: 'customer.export', scope: 'branch' },
      ],
      [[strongUser, b1]],
    );
    const hiddenUser = (await signedIn(tid, 'Hidden')).userId;
    const hidden = await makeRole('Esc hidden', view(), [[hiddenUser, b2]]);
    const cases: [string, string, unknown, string][] = [
      [
        'add a permission the actor lacks',
        unused,
        { version: 1, grants: [...view(), { permission: 'customer.export', scope: 'all' }] },
        '403 ROLE_ESCALATION',
      ],
      [
        'raise the scope above the actor own',
        unused,
        // S15-06a: the manager holds customer.view at all; appointment.view stays branch.
        { version: 1, grants: [...view(), { permission: 'appointment.view', scope: 'all' }] },
        '403 ROLE_ESCALATION',
      ],
      [
        'owner-only permission',
        unused,
        { version: 1, grants: [{ permission: 'channel.connect', scope: 'all' }] },
        '422 INVALID_GRANT',
      ],
      [
        'remove a grant from a role held by a stronger user',
        exporter,
        { version: 1, grants: [{ permission: 'chat.view', scope: 'branch' }] },
        '403 ROLE_ESCALATION',
      ],
      [
        'rename a role held by a stronger user',
        exporter,
        { version: 1, name: 'Esc exporter 2' },
        '403 ROLE_ESCALATION',
      ],
      [
        'holder at a branch outside the actor scope',
        hidden,
        { version: 1, name: 'Esc hidden 2' },
        '404 NOT_FOUND',
      ],
    ];
    for (const [label, id, body, expected] of cases) {
      const before = await getRole(id);
      expect(codeOf(await patch(id, body, manager.token)), label).toBe(expected);
      expect(await getRole(id), label).toEqual(before);
      expect(await auditOf(id), label).toEqual([]);
    }
    // The owner may edit what the manager could not.
    expect(
      (await patch(exporter, { version: 1, name: 'Esc exporter 2' }, owner.token)).status,
    ).toBe(200);
  });

  it('chat.send above chat.view on the WHOLE new list is 422 INVALID_GRANT; nothing changes', async () => {
    const g = (permission: string, scope: string): Grant => ({ permission, scope });
    const holder = (await signedIn(tid, 'Gui tin')).userId;
    const held = await makeRole(
      'Send held',
      [g('chat.view', 'branch'), g('chat.send', 'branch')],
      [[holder, b1]],
    );
    const unused = await makeRole('Send unused', [g('chat.view', 'branch')]);
    const viewer = (await signedIn(tid, 'Chi xem')).userId;
    const viewOnly = await makeRole('Send view only', [g('chat.view', 'branch')], [[viewer, b1]]);
    const cases: [string, string, Grant[]][] = [
      // Only chat.view changes (the delta alone looks fine): judged on the whole list.
      ['lower view under send', held, [g('chat.view', 'assigned'), g('chat.send', 'branch')]],
      ['drop view, keep send', held, [g('chat.send', 'branch')]],
      // Coverage, not rank: assigned reaches conversations assigned at ANY branch.
      [
        'branch view under assigned send',
        held,
        [g('chat.view', 'branch'), g('chat.send', 'assigned')],
      ],
      ['add send above view', unused, [g('chat.view', 'assigned'), g('chat.send', 'branch')]],
      ['send with only queue', unused, [g('chat.queue', 'branch'), g('chat.send', 'branch')]],
    ];
    for (const [label, id, grants] of cases) {
      for (const who of [manager, owner]) {
        const before = await getRole(id);
        expect(codeOf(await patch(id, { version: 1, grants }, who.token)), label).toBe(
          '422 INVALID_GRANT',
        );
        expect(await getRole(id), label).toEqual(before);
        expect(await auditOf(id), label).toEqual([]);
      }
    }
    // Adding only chat.send, covered by the unchanged chat.view, is accepted (the delta alone
    // would lack chat.view: the rule is judged on the whole list, not on the delta).
    const added = await patch(
      viewOnly,
      { version: 1, grants: [g('chat.view', 'branch'), g('chat.send', 'branch')] },
      manager.token,
    );
    expect(added.status).toBe(200);
    // A legacy role (stored before S2-14b2) with chat.send above the manager and no chat.view:
    // repairing it is still judged for escalation on its old grants (403, not waved through).
    const legacyHolder = (await signedIn(tid, 'Gui cu')).userId;
    const legacy = await makeRole('Send legacy', [g('chat.send', 'all')], [[legacyHolder, b1]]);
    const before = await getRole(legacy);
    expect(
      codeOf(
        await patch(legacy, { version: 1, grants: [g('chat.view', 'branch')] }, manager.token),
      ),
    ).toBe('403 ROLE_ESCALATION');
    expect(await getRole(legacy)).toEqual(before);
    expect(
      (await patch(legacy, { version: 1, grants: [g('chat.view', 'branch')] }, owner.token)).status,
    ).toBe(200);
  });

  it('stale version is 409 with nothing changed; every real change bumps the version once', async () => {
    const id = await makeRole('Versioned', view());
    expect((await patch(id, { version: 1, name: 'Versioned 2' }, manager.token)).status).toBe(200);
    const before = await getRole(id);
    expect(before.version).toBe(2);
    for (const version of [1, 3]) {
      expect(codeOf(await patch(id, { version, name: 'Zzz', grants: [] }, manager.token))).toBe(
        '409 VERSION_CONFLICT',
      );
    }
    expect(await getRole(id)).toEqual(before);
    const g = await patch(
      id,
      { version: 2, grants: [{ permission: 'chat.view', scope: 'branch' }] },
      manager.token,
    );
    expect(roleSchema.parse(json(g.text))).toMatchObject({
      version: 3,
      name: 'Versioned 2',
      grants: [{ permission: 'chat.view', scope: 'branch' }],
    });
    const empty = await patch(id, { version: 3, grants: [] }, manager.token);
    expect(roleSchema.parse(json(empty.text))).toMatchObject({ version: 4, grants: [] });
  });

  it('concurrent edits with the same version: exactly one wins', async () => {
    const id = await makeRole('Race', view());
    const replies = await Promise.all(
      ['Race A', 'Race B', 'Race C'].map((name) => patch(id, { version: 1, name }, owner.token)),
    );
    expect(replies.map((r) => codeOf(r)).sort()).toEqual([
      '200',
      '409 VERSION_CONFLICT',
      '409 VERSION_CONFLICT',
    ]);
    expect((await getRole(id)).version).toBe(2);
    expect(await auditOf(id)).toHaveLength(1);
  });

  it('system roles (owner included) are read-only for everyone', async () => {
    for (const id of Object.values(sys)) {
      for (const who of [owner, manager]) {
        expect(codeOf(await patch(id, { version: 1, name: 'Hack' }, who.token))).toBe(
          '403 SYSTEM_ROLE_IMMUTABLE',
        );
      }
    }
    expect(await getRole(sys.owner)).toMatchObject({ version: 1, isSystem: true });
  });

  it('name collision is 409 ROLE_NAME_TAKEN, case-insensitive, and changes nothing', async () => {
    await makeRole('Taken name', view());
    const id = await makeRole('Collider', view());
    const before = await getRole(id);
    for (const name of ['Taken name', 'TAKEN NAME']) {
      expect(codeOf(await patch(id, { version: 1, name, grants: [] }, owner.token))).toBe(
        '409 ROLE_NAME_TAKEN',
      );
    }
    expect(await getRole(id)).toEqual(before);
  });

  it('another tenant or unknown role is 404; a malformed body is 400', async () => {
    for (const id of [foreignRoleId, uuidv7()]) {
      expect(codeOf(await patch(id, { version: 1, name: 'X' }, owner.token))).toBe('404 NOT_FOUND');
    }
    const id = await makeRole('Strict', view());
    const g = [{ permission: 'chat.view', scope: 'branch' }];
    const bad: unknown[] = [
      {},
      { name: 'X' },
      { version: 1 },
      { version: 0, name: 'X' },
      { version: 1, name: 'X', tenantId: tid },
      { version: 1, name: 'X', isSystem: true },
      { version: 1, grants: [g[0], g[0]] },
      { version: 1, grants: [{ permission: 'nope.view', scope: 'all' }] },
      'text',
    ];
    for (const body of bad) {
      expect(codeOf(await patch(id, body, owner.token)), JSON.stringify(body)).toBe(
        '400 BAD_REQUEST',
      );
    }
    expect(codeOf(await patch('not-a-uuid', { version: 1, name: 'X' }, owner.token))).toBe(
      '400 BAD_REQUEST',
    );
    expect((await getRole(id)).version).toBe(1);
  });

  it('holders see the new permissions at their next request, even when the cache cannot be invalidated', async () => {
    const [u1, u2] = [(await signedIn(tid, 'Q1')).userId, (await signedIn(tid, 'Q2')).userId];
    const id = await makeRole(
      'Quan ly vai tro',
      [{ permission: 'role.manage', scope: 'branch' }],
      [
        [u1, b1],
        [u2, b1],
      ],
    );
    const sessions = await Promise.all([u1, u2].map((u) => openSession(tid, u)));
    const list = (s: Who) =>
      send(server.port, 'GET', `${HOST}:${server.port}`, '/roles', {
        lines: [['authorization', `Bearer ${s.token}`]],
      });
    for (const s of sessions) expect((await list(s)).status).toBe(200); // warms both entries
    const spy = vi.spyOn(server.app.get(PermissionCache), 'invalidate').mockResolvedValue(false);
    try {
      const done = await patch(
        id,
        { version: 1, grants: [{ permission: 'chat.view', scope: 'branch' }] },
        owner.token,
      );
      expect(done.status).toBe(200);
      const invalidated = spy.mock.calls.flatMap((c) => c[1] as string[]);
      expect(invalidated.sort()).toEqual([u1, u2].sort());
      for (const s of sessions) expect(codeOf(await list(s))).toBe('403 PERMISSION_DENIED');
    } finally {
      spy.mockRestore();
    }
  });

  it('audits role.updated with what changed: closed flags, grant lists, never the name', async () => {
    const two: Grant[] = [
      { permission: 'customer.view', scope: 'branch' },
      { permission: 'chat.view', scope: 'branch' },
    ];
    const id = await makeRole('Audit me', two);
    await patch(
      id,
      {
        version: 1,
        name: 'Ten bi mat',
        grants: [
          { permission: 'customer.view', scope: 'assigned' },
          { permission: 'customer.edit', scope: 'branch' },
        ],
      },
      manager.token,
    );
    const log = await auditOf(id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: 'role.updated', actorId: manager.userId });
    expect(log[0]!.after).toEqual({
      name: 'changed',
      nameChanged: true,
      grantsChanged: true,
      permissions: (await getRole(id)).grants,
      grantsAdded: [{ permission: 'customer.edit', scope: 'branch' }],
      grantsRemoved: [{ permission: 'chat.view', scope: 'branch' }],
      grantsScopeChanged: [{ permission: 'customer.view', scope: 'assigned' }],
    });
    expect(log[0]!.before).toEqual({
      grantsScopeChanged: [{ permission: 'customer.view', scope: 'branch' }],
    });
    expect(JSON.stringify(log)).not.toContain('Ten bi mat');
    // Rename only: no grant lists; grants only: no name claim.
    const rename = await makeRole('Audit rename', view());
    await patch(rename, { version: 1, name: 'Audit rename 2' }, manager.token);
    expect((await auditOf(rename))[0]!.after).toEqual({
      nameChanged: true,
      grantsChanged: false,
      name: 'changed',
    });
    const grantsOnly = await makeRole('Audit grants', view());
    await patch(grantsOnly, { version: 1, grants: [] }, manager.token);
    const after = (await auditOf(grantsOnly))[0]!.after;
    expect(after).toMatchObject({ nameChanged: false, grantsChanged: true });
    expect(after).not.toHaveProperty('name');
  });

  it('a rename needs no right over the existing grants; adding or widening still does', async () => {
    const strong = await makeRole('Above scope', [
      { permission: 'customer.view', scope: 'all' },
      { permission: 'customer.export', scope: 'all' },
    ]);
    expect((await patch(strong, { version: 1, name: 'Above scope 2' }, manager.token)).status).toBe(
      200,
    );
    // Same grants (reordered) with a new name is still a rename.
    expect(
      (
        await patch(
          strong,
          {
            version: 2,
            name: 'Above scope 3',
            grants: [
              { permission: 'customer.export', scope: 'all' },
              { permission: 'customer.view', scope: 'all' },
            ],
          },
          manager.token,
        )
      ).status,
    ).toBe(200);
    const small = await makeRole('Small', view());
    for (const grants of [
      [...view(), { permission: 'customer.export', scope: 'all' }],
      // S15-06a: customer.view all is the manager's own scope now; appointment.view all is above it.
      [...view(), { permission: 'appointment.view', scope: 'all' }],
    ]) {
      expect(codeOf(await patch(small, { version: 1, grants }, manager.token))).toBe(
        '403 ROLE_ESCALATION',
      );
    }
  });

  it('a role at the version ceiling is 409, not 500, and keeps its state', async () => {
    const id = await makeRole('Ceiling', view());
    await withTenant(tid, (tx) =>
      tx.execute(sql`UPDATE roles SET version = 2147483647 WHERE id = ${id}`),
    );
    expect(codeOf(await patch(id, { version: 2147483647, name: 'Ceiling 2' }, owner.token))).toBe(
      '409 VERSION_CONFLICT',
    );
    expect(await getRole(id)).toMatchObject({ name: 'Ceiling', version: 2147483647 });
  });

  it('404 and system-role 403 win over 422 for owner-only grants', async () => {
    const systemOnly = { version: 1, grants: [{ permission: 'channel.connect', scope: 'all' }] };
    expect(codeOf(await patch(sys.owner, systemOnly, owner.token))).toBe(
      '403 SYSTEM_ROLE_IMMUTABLE',
    );
    expect(codeOf(await patch(foreignRoleId, systemOnly, owner.token))).toBe('404 NOT_FOUND');
    expect(codeOf(await patch(uuidv7(), systemOnly, owner.token))).toBe('404 NOT_FOUND');
  });

  it('an edit that changes nothing is 200, writes and audits nothing, keeps the version', async () => {
    const id = await makeRole('Same', view());
    const before = await getRole(id);
    const spy = vi.spyOn(server.app.get(PermissionCache), 'invalidate');
    try {
      for (const body of [
        { version: 1, name: 'Same' },
        { version: 1, grants: view() },
        { version: 1, name: 'Same', grants: view() },
      ]) {
        const r = await patch(id, body, manager.token);
        expect(r.status).toBe(200);
        expect(roleSchema.parse(json(r.text))).toEqual(before);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(await auditOf(id)).toEqual([]);
    expect(await getRole(id)).toEqual(before);
  });
});
