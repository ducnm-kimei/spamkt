// DELETE /api/roles/:id (S1-14g) over HTTP: the four authorization cases, system roles, ROLE_IN_USE
// for visible and hidden holders (any status), clone provenance, the delete-vs-assign race, atomic
// audit rollback, tenant isolation and the list afterwards.
import { roleListResponseSchema } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  PermissionCache,
  createPermissionCacheRedis,
} from '../../src/modules/rbac/permission-cache.js';
import { PermissionChanges } from '../../src/modules/rbac/permission-change.js';
import { RolesService } from '../../src/modules/rbac/roles.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  bindHost,
  codeOf,
  json,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const HOST = 'ru-d.spa.localhost';
type Who = Awaited<ReturnType<typeof signedIn>>;
let server: Server;
let tid = '';
let b1 = '';
let b2 = '';
let owner: Who, manager: Who, sale: Who;
let sys: Awaited<ReturnType<typeof seedSystemRoles>>;
let foreignRoleId = '';
let fid = '';
const redis = createPermissionCacheRedis(loadApiConfig({ ...process.env, NODE_ENV: 'test' }).redis);

const auth = (t?: string): [string, string][] =>
  t === undefined ? [] : [['authorization', `Bearer ${t}`]];
const del = (id: string, token?: string) =>
  send(server.port, 'DELETE', `${HOST}:${server.port}`, `/roles/${id}`, { lines: auth(token) });
const listIds = async () =>
  roleListResponseSchema
    .parse(
      json(
        (
          await send(server.port, 'GET', `${HOST}:${server.port}`, '/roles?limit=100', {
            lines: auth(owner.token),
          })
        ).text,
      ),
    )
    .items.map((r) => r.id);
const auditOf = (id: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute(
      sql`SELECT action, actor_id AS "actorId", before, after FROM audit_logs WHERE object_id = ${id}`,
    );
    return r.rows as { action: string; actorId: string; before: unknown; after: unknown }[];
  });
const holders = (id: string) =>
  withTenant(tid, (tx) => tx.select().from(userBranchRoles).where(eq(userBranchRoles.roleId, id)));

async function makeRole(name: string, holdersAt: [string, string | null][] = [], basedOn?: string) {
  const id = uuidv7();
  await withTenant(tid, async (tx) => {
    await tx.insert(roles).values({
      id,
      tenantId: tid,
      name,
      ...(basedOn === undefined ? {} : { basedOnRoleId: basedOn }),
    });
    await tx
      .insert(rolePermissions)
      .values({ tenantId: tid, roleId: id, permissionKey: 'customer.view', scope: 'branch' });
    for (const [userId, branchId] of holdersAt) {
      await tx.insert(userBranchRoles).values({ tenantId: tid, userId, branchId, roleId: id });
    }
  });
  return id;
}

beforeAll(async () => {
  tid = await createTestTenant('Spa role delete A');
  fid = await createTestTenant('Spa role delete F');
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
  redis.disconnect();
  await closeDatabase();
});

describe('DELETE /api/roles/:id', () => {
  it('four cases: 401, 403, 204 branch manager (no body, no-store), 204 owner; second delete is 404', async () => {
    const [a, b] = [await makeRole('Del one'), await makeRole('Del two')];
    expect(codeOf(await del(a))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await del(a, sale.token))).toBe('403 PERMISSION_DENIED');
    const mine = await del(a, manager.token);
    expect([mine.status, mine.text, mine.headers['cache-control']]).toEqual([204, '', 'no-store']);
    expect((await del(b, owner.token)).status).toBe(204);
    expect(codeOf(await del(a, owner.token))).toBe('404 NOT_FOUND');
    const left = await listIds();
    expect([a, b].some((id) => left.includes(id))).toBe(false);
    expect(left).toContain(sys.owner);
  });

  it('system roles, owner included, are 403 for everyone and stay', async () => {
    for (const id of Object.values(sys)) {
      for (const who of [owner, manager]) {
        expect(codeOf(await del(id, who.token))).toBe('403 SYSTEM_ROLE_IMMUTABLE');
      }
    }
    expect(await listIds()).toEqual(expect.arrayContaining(Object.values(sys)));
  });

  it('a held role is 409 ROLE_IN_USE: visible, hidden (other branch), chain-wide, disabled and invited holders', async () => {
    const mk = async (status: 'active' | 'invited' | 'disabled') => {
      const id = uuidv7();
      await withTenant(tid, (tx) =>
        tx.insert(users).values({
          id,
          tenantId: tid,
          fullName: status,
          email: `${id}@spa.vn`,
          status,
          ...(status === 'disabled' ? { disabledAt: new Date() } : {}),
        }),
      );
      return id;
    };
    const cases: [string, [string, string | null][]][] = [
      ['visible', [[await mk('active'), b1]]],
      ['hidden at another branch', [[await mk('active'), b2]]],
      ['chain-wide', [[await mk('active'), null]]],
      ['disabled', [[await mk('disabled'), b2]]],
      ['invited', [[await mk('invited'), b1]]],
    ];
    for (const [label, at] of cases) {
      const id = await makeRole(`Held ${label}`, at);
      for (const who of [manager, owner]) {
        expect(codeOf(await del(id, who.token)), label).toBe('409 ROLE_IN_USE');
      }
      expect(await listIds(), label).toContain(id);
      expect(await holders(id), label).toHaveLength(1);
      expect(await auditOf(id), label).toEqual([]);
    }
  });

  it('clones lose only their provenance pointer; grants go with the role; audit has ids only', async () => {
    const source = await makeRole('Source');
    const clone = await makeRole('Clone', [], source);
    expect((await del(source, owner.token)).status).toBe(204);
    const row = await withTenant(tid, async (tx) => ({
      clone: (await tx.select().from(roles).where(eq(roles.id, clone)))[0],
      grants: await tx.select().from(rolePermissions).where(eq(rolePermissions.roleId, source)),
    }));
    expect(row.clone).toMatchObject({ basedOnRoleId: null, tenantId: tid, name: 'Clone' });
    expect(row.grants).toEqual([]);
    const audit = await auditOf(source);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'role.deleted', actorId: owner.userId });
    expect(JSON.stringify(audit)).not.toContain('Source');
  });

  it('deleting bumps version and updated_at of the clones that lose their pointer', async () => {
    const source = await makeRole('Source bump');
    const clone = await makeRole('Clone bump', [], source);
    const read = () =>
      withTenant(tid, async (tx) => (await tx.select().from(roles).where(eq(roles.id, clone)))[0]);
    const before = await read();
    expect((await del(source, owner.token)).status).toBe(204);
    const after = await read();
    expect(after?.basedOnRoleId).toBeNull();
    expect(after?.version).toBe((before?.version ?? 0) + 1);
    expect(after!.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());
  });

  it('an unused role with all-scope grants gets the same verdict from PATCH removal and DELETE', async () => {
    const mk = async () => {
      const id = await makeRole(`Wide ${uuidv7()}`);
      await withTenant(tid, (tx) =>
        tx
          .insert(rolePermissions)
          .values({ tenantId: tid, roleId: id, permissionKey: 'customer.export', scope: 'all' }),
      );
      return id;
    };
    const [a, b] = [await mk(), await mk()];
    const p = await send(server.port, 'PATCH', `${HOST}:${server.port}`, `/roles/${a}`, {
      lines: auth(manager.token),
      body: JSON.stringify({ version: 1, grants: [] }),
    });
    const d = await del(b, manager.token);
    expect([p.status, d.status]).toEqual([200, 204]);
  });

  it('delete racing a role replacement that adds the role: exactly one wins, no dangling holder', async () => {
    for (let i = 0; i < 4; i += 1) {
      const id = await makeRole(`Race ${i}`);
      const target = (await signedIn(tid, `Target ${i}`)).userId;
      await withTenant(tid, (tx) =>
        tx
          .insert(userBranchRoles)
          .values({ tenantId: tid, userId: target, branchId: b1, roleId: sys.sale }),
      );
      const [d, a] = await Promise.all([
        del(id, owner.token),
        send(server.port, 'PUT', `${HOST}:${server.port}`, `/users/${target}/branch-roles`, {
          body: JSON.stringify({ assignments: [{ branchId: b1, roleId: id }] }),
          lines: auth(owner.token),
        }),
      ]);
      const gone = !(await listIds()).includes(id);
      const held = (await holders(id)).length;
      expect(gone ? held : 1 - held, `round ${i}`).toBe(0);
      if (gone) {
        expect([d.status, a.status >= 400], `round ${i}`).toEqual([204, true]);
      } else {
        expect([d.status, a.status], `round ${i}`).toEqual([409, 200]);
      }
    }
  });

  it('an audit failure rolls back the delete', async () => {
    const id = await makeRole('Audit fails');
    const failing = new RolesService(
      new PermissionChanges(
        new PermissionCache(redis),
        { record: () => Promise.reject(new Error('audit down')) } as Pick<AuditWriter, 'record'>,
        { warn: () => undefined },
      ),
    );
    await expect(failing.delete({ tenantId: tid, userId: owner.userId }, id)).rejects.toThrow(
      'audit down',
    );
    expect(await listIds()).toContain(id);
    expect(
      await withTenant(tid, (tx) =>
        tx.select().from(rolePermissions).where(eq(rolePermissions.roleId, id)),
      ),
    ).toHaveLength(1);
  });

  it('another tenant, unknown id: 404 and nothing deleted; malformed id: 400', async () => {
    for (const id of [foreignRoleId, uuidv7()]) {
      expect(codeOf(await del(id, owner.token))).toBe('404 NOT_FOUND');
    }
    expect(codeOf(await del('not-a-uuid', owner.token))).toBe('400 BAD_REQUEST');
    expect(
      await withTenant(fid, (tx) => tx.select().from(roles).where(eq(roles.id, foreignRoleId))),
    ).toHaveLength(1);
  });
});
