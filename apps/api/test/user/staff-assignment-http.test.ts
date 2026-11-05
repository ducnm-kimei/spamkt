// PUT /api/users/:id/branch-roles (S1-13h) over HTTP: the four authorization cases, escalation,
// scoped replacement that keeps hidden assignments, audit content, no-op, tenant isolation,
// invited/disabled targets and immediate effect with the permission cache down.
import { staffSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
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

const HOST = 'sp-r.spa.localhost';
type Who = Awaited<ReturnType<typeof signedIn>>;
type At = { branchId: string | null; roleId: string };
let server: Server;
let tid: string;
let b1: string;
let b2: string;
let sys: Awaited<ReturnType<typeof seedSystemRoles>>;
let owner: Who;
let mgr: Who;
let sale: Who;
let foreign: { id: string; owner: Who; branch: string; user: string };
let seq = 0;

async function staff(status: 'active' | 'invited' | 'disabled', at: At[], tenant = tid) {
  const id = uuidv7();
  const n = ++seq;
  await withTenant(tenant, async (tx) => {
    await tx.insert(users).values({
      id,
      tenantId: tenant,
      fullName: `Nhan vien ${n}`,
      phoneE164: `+84977${String(100000 + n)}`,
      email: `rr${n}-${id.slice(-8)}@spa.vn`,
      status,
      ...(status === 'disabled' ? { disabledAt: new Date() } : {}),
    });
    if (at.length > 0) {
      await tx
        .insert(userBranchRoles)
        .values(at.map((a) => ({ tenantId: tenant, userId: id, ...a })));
    }
  });
  return id;
}
const put = (id: string, assignments: unknown, token?: string, body?: unknown) =>
  send(server.port, 'PUT', `${HOST}:${server.port}`, `/users/${id}/branch-roles`, {
    body: JSON.stringify(body ?? { assignments }),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const held = (id: string, tenant = tid) =>
  withTenant(tenant, async (tx) => {
    const r = await tx.execute(
      sql`SELECT branch_id AS "branchId", role_id AS "roleId" FROM user_branch_roles WHERE user_id = ${id} ORDER BY branch_id NULLS FIRST, role_id`,
    );
    return r.rows as unknown as At[];
  });
const auditsOf = (id: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute(
      sql`SELECT action, actor_id AS "actorId", after FROM audit_logs WHERE object_id = ${id} ORDER BY action, after::text`,
    );
    return r.rows as { action: string; actorId: string; after: unknown }[];
  });
const sortAt = (list: At[]) =>
  [...list].sort((a, b) => `${a.branchId}${a.roleId}`.localeCompare(`${b.branchId}${b.roleId}`));

beforeAll(async () => {
  tid = await createTestTenant('Spa staff roles A');
  bindHost(HOST, tid);
  [owner, mgr, sale] = (await Promise.all(
    ['Chu', 'Quan ly', 'Le tan'].map((n) => signedIn(tid, n)),
  )) as [Who, Who, Who];
  [b1, b2] = [uuidv7(), uuidv7()];
  sys = await withTenant(tid, async (tx) => {
    const s = await seedSystemRoles(tx, tid);
    await tx.insert(branches).values([
      { id: b1, tenantId: tid, name: 'CS1' },
      { id: b2, tenantId: tid, name: 'CS2' },
    ]);
    await tx.insert(userBranchRoles).values([
      { tenantId: tid, userId: owner.userId, branchId: null, roleId: s.owner },
      { tenantId: tid, userId: mgr.userId, branchId: b1, roleId: s.manager },
      { tenantId: tid, userId: sale.userId, branchId: b1, roleId: s.sale },
    ]);
    return s;
  });
  const fid = await createTestTenant('Spa staff roles F');
  const fb = uuidv7();
  await withTenant(fid, async (tx) => {
    await tx.insert(branches).values({ id: fb, tenantId: fid, name: 'FCS' });
  });
  foreign = {
    id: fid,
    owner: await signedIn(fid, 'Chu F'),
    branch: fb,
    user: await staff('active', [], fid),
  };
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('PUT /api/users/:id/branch-roles', () => {
  it('four cases: 401, 403, 200 in scope, 404 out of scope, 400 on a bad body', async () => {
    const t = await staff('active', [{ branchId: b1, roleId: sys.sale }]);
    const set = [{ branchId: b1, roleId: sys.manager }];
    expect(codeOf(await put(t, set))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await put(t, set, sale.token))).toBe('403 PERMISSION_DENIED');
    const ok = await put(t, set, mgr.token);
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(staffSchema.parse(json(ok.text))).toMatchObject({ id: t });
    expect(await held(t)).toEqual([{ branchId: b1, roleId: sys.manager }]);
    const elsewhere = await staff('active', [{ branchId: b2, roleId: sys.sale }]);
    const none = await staff('active', []);
    for (const id of [elsewhere, none, uuidv7(), foreign.user]) {
      expect(codeOf(await put(id, set, mgr.token))).toBe('404 NOT_FOUND');
    }
    expect(await held(elsewhere)).toEqual([{ branchId: b2, roleId: sys.sale }]);
    const dup = [
      { branchId: b1, roleId: sys.sale },
      { branchId: b1, roleId: sys.manager },
    ];
    for (const bad of [
      { assignments: dup },
      { assignments: set, tenantId: tid },
      { assignments: [{ branchId: b1, roleId: sys.sale, extra: 1 }] },
      {},
      { assignments: 'x' },
    ]) {
      expect(codeOf(await put(t, null, mgr.token, bad))).toBe('400 BAD_REQUEST');
    }
    expect(codeOf(await put('nope', set, mgr.token))).toBe('400 BAD_REQUEST');
  });

  it('replaces only the writable set: hidden, chain-wide and archived assignments stay', async () => {
    const archived = uuidv7();
    await withTenant(tid, async (tx) => {
      await tx.insert(branches).values({
        id: archived,
        tenantId: tid,
        name: 'Old',
        status: 'archived',
        archivedAt: new Date(),
      });
    });
    const t = await staff('active', [
      { branchId: null, roleId: sys.sale },
      { branchId: b1, roleId: sys.sale },
      { branchId: b2, roleId: sys.sale },
      { branchId: archived, roleId: sys.sale },
    ]);
    const keep = sortAt([
      { branchId: null, roleId: sys.sale },
      { branchId: b2, roleId: sys.sale },
      { branchId: archived, roleId: sys.sale },
    ]);
    // Manager A: role change at b1 keeps the three others (the chain-wide one is not writable).
    expect((await put(t, [{ branchId: b1, roleId: sys.manager }], mgr.token)).status).toBe(200);
    expect(sortAt(await held(t))).toEqual(sortAt([...keep, { branchId: b1, roleId: sys.manager }]));
    // Empty replacement clears only the writable set.
    const cleared = await put(t, [], mgr.token);
    expect(cleared.status).toBe(200);
    expect(sortAt(await held(t))).toEqual(keep);
    // The target is no longer visible to the manager: minimal body, nothing out of scope named.
    const r = staffSchema.parse(json(cleared.text));
    expect(r).toMatchObject({ id: t, memberships: [], hasHiddenMemberships: true, phone: null });
    expect(r.email).toBeNull();
    // Submitting a location outside the writable set is refused, never silently dropped.
    for (const loc of [b2, null, archived, foreign.branch]) {
      expect(codeOf(await put(t, [{ branchId: loc, roleId: sys.sale }], mgr.token))).toBe(
        '404 NOT_FOUND',
      );
    }
    expect(sortAt(await held(t))).toEqual(keep);
    // The owner (all scope) replaces everything except the archived assignment.
    expect((await put(t, [{ branchId: b2, roleId: sys.manager }], owner.token)).status).toBe(200);
    expect(sortAt(await held(t))).toEqual(
      sortAt([
        { branchId: archived, roleId: sys.sale },
        { branchId: b2, roleId: sys.manager },
      ]),
    );
  });

  it('the response lists only memberships in the caller scope, hidden ones as a boolean', async () => {
    const t = await staff('active', [
      { branchId: null, roleId: sys.sale },
      { branchId: b1, roleId: sys.sale },
      { branchId: b2, roleId: sys.sale },
    ]);
    const res = await put(t, [{ branchId: b1, roleId: sys.manager }], mgr.token);
    expect(res.status).toBe(200);
    const body = staffSchema.parse(json(res.text));
    expect(body.memberships.map((m) => m.branch?.id ?? null)).toEqual([b1]);
    expect(body.hasHiddenMemberships).toBe(true);
    expect(res.text).not.toContain(b2);
    // The owner (all scope) replaces everything writable and sees what is left, none hidden.
    const all = staffSchema.parse(
      json((await put(t, [{ branchId: b2, roleId: sys.manager }], owner.token)).text),
    );
    expect(all.memberships.map((m) => m.branch?.id)).toEqual([b2]);
    expect(all.hasHiddenMemberships).toBe(false);
  });

  it('a target that becomes invisible gets a minimal body without names', async () => {
    const t = await staff('active', [
      { branchId: b1, roleId: sys.sale },
      { branchId: b2, roleId: sys.manager },
    ]);
    const res = await put(t, [], mgr.token);
    expect(res.status).toBe(200);
    expect(staffSchema.parse(json(res.text))).toMatchObject({
      id: t,
      memberships: [],
      hasHiddenMemberships: true,
      phone: null,
      email: null,
      lastLoginAt: null,
    });
    expect(res.text).not.toContain(b2);
    // Nothing is left at all: honest false.
    const bare = await staff('active', [{ branchId: b1, roleId: sys.sale }]);
    const none = staffSchema.parse(json((await put(bare, [], mgr.token)).text));
    expect(none).toMatchObject({ memberships: [], hasHiddenMemberships: false });
  });

  it('escalation attempts are refused and change nothing', async () => {
    const exportRole = uuidv7();
    const foreignRole = uuidv7();
    await withTenant(tid, async (tx) => {
      await tx.insert(roles).values({ id: exportRole, tenantId: tid, name: 'Xuat' });
      await tx.insert(rolePermissions).values({
        tenantId: tid,
        roleId: exportRole,
        permissionKey: 'customer.export',
        scope: 'branch',
      });
    });
    await withTenant(foreign.id, async (tx) => {
      await tx.insert(roles).values({ id: foreignRole, tenantId: foreign.id, name: 'F' });
    });
    const t = await staff('active', [{ branchId: b1, roleId: sys.sale }]);
    const before = await held(t);
    const refuse = async (assignments: At[], expected: string, token = mgr.token) => {
      expect(codeOf(await put(t, assignments, token))).toBe(expected);
      expect(await held(t)).toEqual(before);
    };
    await refuse([{ branchId: b1, roleId: exportRole }], '403 ROLE_ESCALATION');
    await refuse([{ branchId: b1, roleId: sys.owner }], '403 ROLE_ESCALATION');
    await refuse([{ branchId: null, roleId: sys.sale }], '404 NOT_FOUND');
    await refuse([{ branchId: b1, roleId: foreignRole }], '404 NOT_FOUND');
    await refuse([{ branchId: b1, roleId: uuidv7() }], '404 NOT_FOUND');
    // Even the owner cannot put the owner role on a branch (database rule, also checked here).
    await refuse(
      [{ branchId: b1, roleId: sys.owner }],
      '400 OWNER_ROLE_CHAIN_WIDE_ONLY',
      owner.token,
    );
    // A stronger current role cannot be taken away by a weaker manager.
    const strong = await staff('active', [{ branchId: b1, roleId: exportRole }]);
    expect(codeOf(await put(strong, [], mgr.token))).toBe('403 ROLE_ESCALATION');
    expect(await held(strong)).toEqual([{ branchId: b1, roleId: exportRole }]);
    // A legacy custom role breaking chat.send-within-chat.view (stored before S2-14b2) that holds a
    // grant above the manager: its INVALID_GRANT shape must not skip the escalation check.
    const legacy = uuidv7();
    await withTenant(tid, async (tx) => {
      await tx.insert(roles).values({ id: legacy, tenantId: tid, name: 'Gui cu' });
      await tx.insert(rolePermissions).values({
        tenantId: tid,
        roleId: legacy,
        permissionKey: 'chat.send',
        scope: 'all',
      });
    });
    const legacyHolder = await staff('active', [{ branchId: b1, roleId: legacy }]);
    expect(codeOf(await put(legacyHolder, [], mgr.token))).toBe('403 ROLE_ESCALATION');
    expect(await held(legacyHolder)).toEqual([{ branchId: b1, roleId: legacy }]);
    // Assigning it is refused too (403 on assign; 422 is for create/update).
    expect(codeOf(await put(t, [{ branchId: b1, roleId: legacy }], owner.token))).toBe(
      '403 ROLE_ESCALATION',
    );
    expect(await held(t)).toEqual(before);
    // The owner may take it away.
    expect((await put(legacyHolder, [], owner.token)).status).toBe(200);
    // An owner target is invisible to a branch manager.
    expect(codeOf(await put(owner.userId, [], mgr.token))).toBe('404 NOT_FOUND');
  });

  it('audits one entry per applied change, with ids only; an identical replacement writes nothing', async () => {
    const t = await staff('active', [
      { branchId: b1, roleId: sys.sale },
      { branchId: b2, roleId: sys.sale },
    ]);
    expect((await put(t, [{ branchId: b1, roleId: sys.manager }], mgr.token)).status).toBe(200);
    const log = await auditsOf(t);
    expect(log.map((a) => [a.action, a.actorId, a.after])).toEqual([
      ['user_role.assigned', mgr.userId, { roleId: sys.manager, branchId: b1 }],
      ['user_role.revoked', mgr.userId, { roleId: sys.sale, branchId: b1 }],
    ]);
    const stamp = (await withTenant(
      tid,
      async (tx) =>
        (
          await tx.execute(
            sql`SELECT max(created_at) AS m FROM user_branch_roles WHERE user_id = ${t}`,
          )
        ).rows[0],
    )) as { m: Date };
    const events = () =>
      withTenant(tid, async (tx) =>
        Number((await tx.execute(sql`SELECT count(*) AS n FROM outbox_events`)).rows[0]!.n),
      );
    const before = await events();
    expect((await put(t, [{ branchId: b1, roleId: sys.manager }], mgr.token)).status).toBe(200);
    expect(await auditsOf(t)).toEqual(log);
    expect(await events()).toBe(before);
    expect(
      (await withTenant(
        tid,
        async (tx) =>
          (
            await tx.execute(
              sql`SELECT max(created_at) AS m FROM user_branch_roles WHERE user_id = ${t}`,
            )
          ).rows[0],
      )) as { m: Date },
    ).toEqual(stamp);
  });

  it('invited and disabled targets are handled as if active', async () => {
    const exportRole = uuidv7();
    await withTenant(tid, async (tx) => {
      await tx.insert(roles).values({ id: exportRole, tenantId: tid, name: 'Xuat 2' });
      await tx.insert(rolePermissions).values({
        tenantId: tid,
        roleId: exportRole,
        permissionKey: 'customer.export',
        scope: 'branch',
      });
    });
    for (const status of ['invited', 'disabled'] as const) {
      const t = await staff(status, [{ branchId: b1, roleId: sys.sale }]);
      expect((await put(t, [{ branchId: b1, roleId: sys.manager }], mgr.token)).status).toBe(200);
      const strong = await staff(status, [{ branchId: b1, roleId: exportRole }]);
      expect(codeOf(await put(strong, [], mgr.token))).toBe('403 ROLE_ESCALATION');
    }
  });

  it('takes effect on the next request even when the permission cache cannot be invalidated', async () => {
    const id = await staff('active', [{ branchId: b1, roleId: sys.manager }]);
    const s = await openSession(tid, id);
    const list = () =>
      send(server.port, 'GET', `${HOST}:${server.port}`, '/users', {
        lines: [['authorization', `Bearer ${s.token}`]],
      });
    expect((await list()).status).toBe(200); // warms the cache entry
    const spy = vi.spyOn(server.app.get(PermissionCache), 'invalidate').mockResolvedValue(false);
    try {
      expect((await put(id, [{ branchId: b1, roleId: sys.sale }], owner.token)).status).toBe(200);
      expect(spy).toHaveBeenCalled();
      expect(codeOf(await list())).toBe('403 PERMISSION_DENIED');
    } finally {
      spy.mockRestore();
    }
  });

  it('a rolled-back replacement leaves no audit and invalidates nothing', async () => {
    const t = await staff('active', [{ branchId: b1, roleId: sys.sale }]);
    const spy = vi.spyOn(server.app.get(PermissionCache), 'invalidate');
    try {
      expect(codeOf(await put(t, [{ branchId: b1, roleId: sys.owner }], mgr.token))).toBe(
        '403 ROLE_ESCALATION',
      );
      expect(spy).not.toHaveBeenCalled();
      expect(await auditsOf(t)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('cross-tenant: a foreign user is invisible and a foreign branch is not accepted', async () => {
    const t = await staff('active', [{ branchId: b1, roleId: sys.sale }]);
    expect(
      codeOf(await put(t, [{ branchId: foreign.branch, roleId: sys.sale }], owner.token)),
    ).toBe('404 NOT_FOUND');
    expect(codeOf(await put(foreign.user, [], owner.token))).toBe('404 NOT_FOUND');
    expect(await held(foreign.user, foreign.id)).toEqual([]);
  });
});
