// S7-02c: customer.import uses the existing HTTP anti-escalation checks and permission cache.
// Real Postgres/RLS and Redis through the session harness; no external services.
import { meResponseSchema, type PermissionGrant, roleSchema } from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import { and, eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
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

const HOST = 'customer-import-permission.spa.localhost';
type Who = Awaited<ReturnType<typeof signedIn>>;
const management: PermissionGrant[] = [
  { permission: 'user.manage', scope: 'all' },
  { permission: 'role.manage', scope: 'all' },
];
const importing = (scope: 'branch' | 'all'): PermissionGrant[] => [
  { permission: 'customer.import', scope },
];
let server: Server;
let tid = '';
let b = '';
let c = '';
let foreignRoleId = '';
let owner: Who, manager: Who, importer: Who, noImport: Who, staffB: Who, staffC: Who;
let importerRoleId = '';

const post = (body: unknown, who: Who) =>
  send(server.port, 'POST', `${HOST}:${server.port}`, '/roles', {
    body: JSON.stringify(body),
    lines: [['authorization', `Bearer ${who.token}`]],
  });
const patch = (id: string, body: unknown, who: Who) =>
  send(server.port, 'PATCH', `${HOST}:${server.port}`, `/roles/${id}`, {
    body: JSON.stringify(body),
    lines: [['authorization', `Bearer ${who.token}`]],
  });
const get = (path: string, who: Who) =>
  send(server.port, 'GET', `${HOST}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${who.token}`]],
  });
const me = async (who: Who) => {
  const reply = await get('/me', who);
  expect(reply.status, reply.text).toBe(200);
  return meResponseSchema.parse(json(reply.text));
};

async function makeRole(name: string, grants: PermissionGrant[], holders: [Who, string][] = []) {
  const id = uuidv7();
  await withTenant(tid, async (tx) => {
    await lockRbacRevision(tx);
    await tx.insert(roles).values({ id, tenantId: tid, name });
    if (grants.length > 0) {
      await tx.insert(rolePermissions).values(
        grants.map(({ permission, scope }) => ({
          tenantId: tid,
          roleId: id,
          permissionKey: permission,
          scope,
        })),
      );
    }
    for (const [who, branchId] of holders) {
      await tx.insert(userBranchRoles).values({
        tenantId: tid,
        userId: who.userId,
        branchId,
        roleId: id,
      });
    }
  });
  return id;
}

beforeAll(async () => {
  tid = await createTestTenant('Spa customer import permission');
  const fid = await createTestTenant('Spa customer import foreign');
  bindHost(HOST, tid);
  [owner, manager, importer, noImport, staffB, staffC] = (await Promise.all(
    ['Owner', 'Manager', 'Importer', 'Role manager', 'Staff B', 'Staff C'].map((name) =>
      signedIn(tid, name),
    ),
  )) as [Who, Who, Who, Who, Who, Who];
  [b, c, foreignRoleId] = [uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tid, async (tx) => {
    await lockRbacRevision(tx);
    const sys = await seedSystemRoles(tx, tid);
    await tx.insert(branches).values([
      { id: b, tenantId: tid, name: 'B' },
      { id: c, tenantId: tid, name: 'C' },
    ]);
    await tx.insert(userBranchRoles).values([
      { tenantId: tid, userId: owner.userId, branchId: null, roleId: sys.owner },
      { tenantId: tid, userId: manager.userId, branchId: b, roleId: sys.manager },
    ]);
  });
  importerRoleId = await makeRole(
    'Import at B',
    [...management, ...importing('branch')],
    [[importer, b]],
  );
  await makeRole('Management without import', management, [[noImport, b]]);
  await makeRole(
    'Staff without grants',
    [],
    [
      [staffB, b],
      [staffC, c],
    ],
  );
  await withTenant(fid, async (tx) => {
    await lockRbacRevision(tx);
    await tx.insert(roles).values({ id: foreignRoleId, tenantId: fid, name: 'Foreign role' });
  });
  server = await startServer();
});

afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('customer.import delegation over HTTP', () => {
  it('defaults to owner all and no grant for the system manager', async () => {
    expect((await me(owner)).permissions['customer.import']).toMatchObject({ all: true });
    expect((await me(manager)).permissions['customer.import']).toBeUndefined();
  });

  it.each(['branch', 'all'] as const)(
    'owner creates and edits an import role at %s',
    async (scope) => {
      const created = await post(
        { name: `Owner import ${scope}`, grants: importing(scope) },
        owner,
      );
      expect(created.status, created.text).toBe(201);
      expect(roleSchema.parse(json(created.text)).grants).toEqual(importing(scope));
      const id = await makeRole(`Owner edit ${scope}`, []);
      const edited = await patch(id, { version: 1, grants: importing(scope) }, owner);
      expect(edited.status, edited.text).toBe(200);
      expect(roleSchema.parse(json(edited.text)).grants).toEqual(importing(scope));
    },
  );

  it.each(['system manager', 'custom role manager'] as const)(
    '%s cannot create or add import',
    async (actor) => {
      const who = actor === 'system manager' ? manager : noImport;
      expect(
        codeOf(await post({ name: `Refused ${actor}`, grants: importing('branch') }, who)),
      ).toBe('403 ROLE_ESCALATION');
      const id = await makeRole(`Refused edit ${actor}`, []);
      expect(codeOf(await patch(id, { version: 1, grants: importing('branch') }, who))).toBe(
        '403 ROLE_ESCALATION',
      );
      expect(roleSchema.parse(json((await get(`/roles/${id}`, owner)).text))).toMatchObject({
        version: 1,
        grants: [],
      });
    },
  );

  it('branch importer creates and edits branch grants but cannot grant all, including to itself', async () => {
    const created = await post({ name: 'Delegated import', grants: importing('branch') }, importer);
    expect(created.status, created.text).toBe(201);
    const id = await makeRole('Delegated edit', []);
    expect((await patch(id, { version: 1, grants: importing('branch') }, importer)).status).toBe(
      200,
    );
    expect(
      codeOf(await post({ name: 'Escalated import', grants: importing('all') }, importer)),
    ).toBe('403 ROLE_ESCALATION');
    expect(codeOf(await patch(id, { version: 2, grants: importing('all') }, importer))).toBe(
      '403 ROLE_ESCALATION',
    );
    expect(
      codeOf(
        await patch(
          importerRoleId,
          { version: 1, grants: [...management, ...importing('all')] },
          importer,
        ),
      ),
    ).toBe('403 ROLE_ESCALATION');
  });

  it('another tenant role is 404 for reads, edits and cloning', async () => {
    expect(codeOf(await get(`/roles/${foreignRoleId}`, owner))).toBe('404 NOT_FOUND');
    expect(
      codeOf(await patch(foreignRoleId, { version: 1, grants: importing('branch') }, owner)),
    ).toBe('404 NOT_FOUND');
    expect(codeOf(await post({ name: 'Foreign clone', basedOnRoleId: foreignRoleId }, owner))).toBe(
      '404 NOT_FOUND',
    );
  });

  it('import at B gives no import at C, even with user/role.manage all', async () => {
    expect((await me(importer)).permissions['customer.import']).toEqual({
      all: false,
      branchIds: [b],
      assigned: false,
      own: false,
    });
    const id = await makeRole('Import assignment', importing('branch'));
    const assign = (staff: Who, branchId: string) =>
      send(server.port, 'PUT', `${HOST}:${server.port}`, `/users/${staff.userId}/branch-roles`, {
        body: JSON.stringify({ assignments: [{ branchId, roleId: id }] }),
        lines: [['authorization', `Bearer ${importer.token}`]],
      });
    expect((await assign(staffB, b)).status).toBe(200);
    expect(codeOf(await assign(staffC, c))).toBe('403 ROLE_ESCALATION');
    const holderAtC = await signedIn(tid, 'Role holder at C');
    const heldAtC = await makeRole('Role held at C', [], [[holderAtC, c]]);
    expect(
      codeOf(await patch(heldAtC, { version: 1, grants: importing('branch') }, importer)),
    ).toBe('403 ROLE_ESCALATION');
  });

  it.each(['HTTP role update', 'direct grant deletion'] as const)(
    'revocation by %s takes effect on the next permission read',
    async (method) => {
      const who = await signedIn(tid, `Revoked ${method}`);
      const id = await makeRole(
        `Revoked role ${method}`,
        [...management, ...importing('branch')],
        [[who, b]],
      );
      expect((await me(who)).permissions['customer.import']).toMatchObject({ branchIds: [b] });
      const cache = server.app.get(PermissionCache);
      await eventually(async () => {
        expect(
          (await cache.read(tid, who.userId))?.effective.permissions['customer.import'],
        ).toMatchObject({ branchIds: [b] });
      });
      if (method === 'HTTP role update') {
        const reply = await patch(id, { version: 1, grants: management }, owner);
        expect(reply.status, reply.text).toBe(200);
        expect(await cache.read(tid, who.userId)).toBeUndefined();
      } else {
        await withTenant(tid, async (tx) => {
          await lockRbacRevision(tx);
          await tx
            .delete(rolePermissions)
            .where(
              and(
                eq(rolePermissions.roleId, id),
                eq(rolePermissions.permissionKey, 'customer.import'),
              ),
            );
        });
      }
      expect((await me(who)).permissions['customer.import']).toBeUndefined();
      expect(
        codeOf(await post({ name: `After ${method}`, grants: importing('branch') }, who)),
      ).toBe('403 ROLE_ESCALATION');
    },
  );
});
