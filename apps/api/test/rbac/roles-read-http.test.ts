// GET /api/permissions, GET /api/roles and GET /api/roles/:id (S1-14b) over HTTP: the four
// authorization cases, tenant isolation, system roles flagged, owner-only grants on the owner role,
// strict cursor parsing and no assignee data in any answer.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PERMISSION_CATALOGUE,
  PERMISSIONS,
  permissionCatalogueResponseSchema,
  roleListResponseSchema,
  roleSchema,
} from '@spamkt/shared';
import { branches, roles, rolePermissions, userBranchRoles } from '../../src/db/schema/index.js';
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

const HOST_A = 'rr-a.spa.localhost';
const HOST_B = 'rr-b.spa.localhost';
type Who = Awaited<ReturnType<typeof signedIn>>;
let server: Server;
let tenantA = '';
let tenantB = '';
let owner: Who, manager: Who, sale: Who, ownerB: Who;
let ownerRoleId = '';
let customId = '';
let foreignId = '';

const get = (path: string, token?: string, host = HOST_A) =>
  send(server.port, 'GET', `${host}:${server.port}`, path, {
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const list = async (path: string, who: Who) =>
  roleListResponseSchema.parse(json((await get(path, who.token)).text));

beforeAll(async () => {
  tenantA = await createTestTenant('Spa roles A');
  tenantB = await createTestTenant('Spa roles B');
  bindHost(HOST_A, tenantA);
  bindHost(HOST_B, tenantB);
  [owner, manager, sale, ownerB] = await Promise.all([
    signedIn(tenantA, 'Chu'),
    signedIn(tenantA, 'Quan ly'),
    signedIn(tenantA, 'Le tan'),
    signedIn(tenantB, 'Chu B'),
  ]);
  customId = uuidv7();
  foreignId = uuidv7();
  await withTenant(tenantA, async (tx) => {
    const ids = await seedSystemRoles(tx, tenantA);
    ownerRoleId = ids.owner;
    await tx.insert(roles).values({
      id: customId,
      tenantId: tenantA,
      name: 'Tu van',
      basedOnRoleId: ids.sale,
    });
    await tx.insert(rolePermissions).values({
      tenantId: tenantA,
      roleId: customId,
      permissionKey: 'customer.view',
      scope: 'own',
    });
    const branchId = uuidv7();
    await tx.insert(branches).values({ id: branchId, tenantId: tenantA, name: 'CS1' });
    for (const [u, r, b] of [
      [owner, 'owner', null],
      [manager, 'manager', branchId],
      [sale, 'sale', null],
    ] as const) {
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: tenantA, userId: u.userId, branchId: b, roleId: ids[r] });
    }
  });
  await withTenant(tenantB, async (tx) => {
    const ids = await seedSystemRoles(tx, tenantB);
    await tx
      .insert(roles)
      .values({ id: foreignId, tenantId: tenantB, name: 'Chi cua B', basedOnRoleId: ids.sale });
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tenantB, userId: ownerB.userId, branchId: null, roleId: ids.owner });
  });
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('authorization (all three routes)', () => {
  it('four cases: 401 anonymous, 403 without role.manage, 200 branch-scoped, 200 all', async () => {
    for (const path of ['/permissions', '/roles', `/roles/${customId}`]) {
      expect(codeOf(await get(path))).toBe('401 AUTH_UNAUTHENTICATED');
      expect(codeOf(await get(path, sale.token))).toBe('403 PERMISSION_DENIED');
      for (const who of [manager, owner]) {
        const reply = await get(path, who.token);
        expect([reply.status, reply.headers['cache-control']]).toEqual([200, 'no-store']);
      }
    }
  });
});

describe('GET /api/permissions', () => {
  it('serves the whole catalogue with flags and i18n keys', async () => {
    const body = permissionCatalogueResponseSchema.parse(
      json((await get('/permissions', owner.token)).text),
    );
    expect(body.items.map((i) => i.permission)).toEqual([...PERMISSIONS]);
    const connect = body.items.find((i) => i.permission === 'channel.connect')!;
    expect(connect).toMatchObject({ systemOnly: true, labelKey: 'permission.channel.connect' });
    expect(body.items.some((i) => i.phase === 2)).toBe(
      PERMISSIONS.some((p) => PERMISSION_CATALOGUE[p].phase === 2),
    );
    expect(body.items.some((i) => i.sensitive)).toBe(true);
  });
});

describe('GET /api/roles', () => {
  it("lists this tenant's roles only: five system roles flagged plus the custom one", async () => {
    const page = await list('/roles?limit=100', manager);
    expect(page.items).toHaveLength(6);
    expect(
      page.items
        .filter((r) => r.isSystem)
        .map((r) => r.systemKey)
        .sort(),
    ).toEqual(['manager', 'owner', 'sale', 'technician', 'doctor'].sort());
    expect(page.items.find((r) => r.id === customId)).toMatchObject({
      isSystem: false,
      systemKey: null,
      version: 1,
    });
    expect(page.items.map((r) => r.id)).not.toContain(foreignId);
    expect(page.items.map((r) => r.id)).toEqual([...page.items.map((r) => r.id)].sort());
  });

  it('no assignee, member count or grant data leaves the list', async () => {
    const reply = await get('/roles?limit=100', owner.token);
    for (const who of [owner, manager, sale, ownerB]) {
      expect(reply.text).not.toContain(who.userId);
    }
    for (const row of roleListResponseSchema.parse(json(reply.text)).items) {
      expect(Object.keys(row).sort()).toEqual(
        [
          'basedOnRoleId',
          'createdAt',
          'id',
          'isSystem',
          'name',
          'systemKey',
          'updatedAt',
          'version',
        ].sort(),
      );
    }
  });

  it('cursor pages are stable and bounded; malformed query is 400', async () => {
    const first = await list('/roles?limit=4', owner);
    expect(first.items).toHaveLength(4);
    expect(first.nextCursor).toBe(first.items[3]!.id);
    const second = await list(`/roles?limit=4&cursor=${first.nextCursor}`, owner);
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    expect(second.items.every((r) => r.id > first.items[3]!.id)).toBe(true);
    for (const q of ['cursor=x', 'limit=0', 'limit=101', 'limit=a', 'tenantId=x', 'x=1']) {
      expect(codeOf(await get(`/roles?${q}`, owner.token)), q).toBe('400 BAD_REQUEST');
    }
  });
});

describe('GET /api/roles/:id', () => {
  it('shows grants and version; the owner role carries its owner-only grants', async () => {
    const custom = roleSchema.parse(json((await get(`/roles/${customId}`, manager.token)).text));
    expect(custom).toMatchObject({
      name: 'Tu van',
      version: 1,
      isSystem: false,
      grants: [{ permission: 'customer.view', scope: 'own' }],
    });
    const ownerRole = roleSchema.parse(
      json((await get(`/roles/${ownerRoleId}`, manager.token)).text),
    );
    expect(ownerRole).toMatchObject({ isSystem: true, systemKey: 'owner' });
    expect(ownerRole.grants.find((g) => g.permission === 'channel.connect')).toEqual({
      permission: 'channel.connect',
      scope: 'all',
    });
  });

  it("another tenant's role, unknown id: the same 404; bad id 400; no assignee data", async () => {
    expect(codeOf(await get(`/roles/${foreignId}`, owner.token))).toBe('404 NOT_FOUND');
    expect(codeOf(await get(`/roles/${uuidv7()}`, owner.token))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('/roles/nope', owner.token))).toBe('400 BAD_REQUEST');
    const own = await get(`/roles/${foreignId}`, ownerB.token, HOST_B);
    expect(own.status).toBe(200);
    const detail = await get(`/roles/${ownerRoleId}`, owner.token);
    expect(detail.text).not.toContain(owner.userId);
    expect(Object.keys(json(detail.text) as object)).not.toContain('members');
  });

  it('omits grants whose key left the catalogue; the role stays openable', async () => {
    await withTenant(tenantA, (tx) =>
      tx.insert(rolePermissions).values({
        tenantId: tenantA,
        roleId: customId,
        permissionKey: 'legacy.gone_feature',
        scope: 'all',
      }),
    );
    const reply = await get(`/roles/${customId}`, owner.token);
    expect(reply.status).toBe(200);
    expect(roleSchema.parse(json(reply.text)).grants).toEqual([
      { permission: 'customer.view', scope: 'own' },
    ]);
  });

  it('grants never leak between roles or tenants', async () => {
    await withTenant(tenantB, (tx) =>
      tx.insert(rolePermissions).values({
        tenantId: tenantB,
        roleId: foreignId,
        permissionKey: 'customer.export',
        scope: 'branch',
      }),
    );
    const custom = roleSchema.parse(json((await get(`/roles/${customId}`, owner.token)).text));
    expect(custom.grants).toEqual([{ permission: 'customer.view', scope: 'own' }]);
    const foreign = roleSchema.parse(
      json((await get(`/roles/${foreignId}`, ownerB.token, HOST_B)).text),
    );
    expect(foreign.grants).toEqual([{ permission: 'customer.export', scope: 'branch' }]);
  });

  it('reads the grants and version of one snapshot', async () => {
    await withTenant(tenantA, (tx) =>
      tx.execute(sql`UPDATE roles SET version = 7 WHERE id = ${customId}::uuid`),
    );
    const role = roleSchema.parse(json((await get(`/roles/${customId}`, owner.token)).text));
    expect(role.version).toBe(7);
  });
});
