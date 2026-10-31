// RolesService.create (S1-14d) on the real schema as spa_app under RLS: creation and cloning
// through PermissionChanges kind role. Authorization (four cases), escalation, owner clone,
// name collision (also concurrent), atomic rollback on audit failure, tenant isolation and a
// sensitive-data-free audit entry.
import { and, eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { roleCreateRequestSchema } from '@spamkt/shared';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  auditLogs,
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
import { createTestTenant } from '../support/tenant-fixture.js';

const redis = createPermissionCacheRedis(loadApiConfig({ ...process.env, NODE_ENV: 'test' }).redis);
const quiet = { warn: () => undefined };
const service = (audit: Pick<AuditWriter, 'record'> = new AuditWriter()) =>
  new RolesService(new PermissionChanges(new PermissionCache(redis), audit, quiet));
afterAll(async () => {
  redis.disconnect();
  await closeDatabase();
});

type Grants = { permission: string; scope: string }[];
const grant = (permission: string, scope: string) => ({ permission, scope });

async function fixture() {
  const tenantId = await createTestTenant('Spa role create');
  const branchId = uuidv7();
  const ids = { owner: uuidv7(), mgr: uuidv7(), sale: uuidv7() };
  const custom = uuidv7();
  const sys = await withTenant(tenantId, async (tx) => {
    const s = await seedSystemRoles(tx, tenantId);
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'CS1' });
    await tx.insert(users).values(
      Object.entries(ids).map(([k, id]) => ({
        id,
        tenantId,
        fullName: k,
        email: `${k}@spa.vn`,
        status: 'active' as const,
      })),
    );
    await tx.insert(roles).values({ id: custom, tenantId, name: 'Exporter' });
    await tx.insert(rolePermissions).values([
      { tenantId, roleId: custom, permissionKey: 'chat.view', scope: 'branch' },
      { tenantId, roleId: custom, permissionKey: 'customer.export', scope: 'all' },
    ]);
    await tx.insert(userBranchRoles).values([
      { tenantId, userId: ids.owner, branchId: null, roleId: s.owner },
      { tenantId, userId: ids.mgr, branchId, roleId: s.manager },
      { tenantId, userId: ids.sale, branchId, roleId: s.sale },
    ]);
    return s;
  });
  return { tenantId, ids, sys, custom };
}

const code = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { getStatus?: () => number; code?: string; message?: string }) =>
      `${e.getStatus?.()} ${e.code}`,
  );
const count = (tenantId: string, name: string) =>
  withTenant(tenantId, async (tx) => {
    const rows = await tx.select({ id: roles.id }).from(roles).where(eq(roles.name, name));
    const grantRows = await tx.select().from(rolePermissions);
    return { roles: rows.length, grants: grantRows.length };
  });

describe('RolesService.create', () => {
  it('owner creates a role from scratch with server-derived identity', async () => {
    const f = await fixture();
    const grants = [grant('chat.view', 'branch'), grant('customer.view', 'all')] as Grants;
    const role = await service().create({ tenantId: f.tenantId, userId: f.ids.owner }, {
      name: 'Lễ tân',
      grants,
    } as never);
    expect(role).toMatchObject({
      name: 'Lễ tân',
      isSystem: false,
      systemKey: null,
      basedOnRoleId: null,
      version: 1,
    });
    expect(role.grants).toHaveLength(2);
    const stored = await withTenant(f.tenantId, (tx) =>
      tx.select().from(roles).where(eq(roles.id, role.id)),
    );
    expect(stored[0]).toMatchObject({ tenantId: f.tenantId, createdBy: f.ids.owner });
    // An empty grant list is explicit and allowed.
    const empty = await service().create({ tenantId: f.tenantId, userId: f.ids.owner }, {
      name: 'Trống',
      grants: [],
    } as never);
    expect(empty.grants).toEqual([]);
  });

  it('clones a system role and a custom role; omitted grants copy, supplied replace; source untouched', async () => {
    const f = await fixture();
    const actor = { tenantId: f.tenantId, userId: f.ids.owner };
    const fromSale = await service().create(actor, { name: 'Sale 2', basedOnRoleId: f.sys.sale });
    expect(fromSale.basedOnRoleId).toBe(f.sys.sale);
    const source = await withTenant(f.tenantId, (tx) =>
      tx.select().from(rolePermissions).where(eq(rolePermissions.roleId, f.sys.sale)),
    );
    expect(fromSale.grants).toHaveLength(source.length);
    const fromCustom = await service().create(actor, {
      name: 'Exporter 2',
      basedOnRoleId: f.custom,
      grants: [grant('chat.view', 'assigned')],
    } as never);
    expect(fromCustom.grants).toEqual([{ permission: 'chat.view', scope: 'assigned' }]);
    const after = await withTenant(f.tenantId, (tx) =>
      tx.select().from(rolePermissions).where(eq(rolePermissions.roleId, f.custom)),
    );
    expect(after).toHaveLength(2);
  });

  it('clones every non-owner system role as the owner; stale or non-custom source grants are dropped', async () => {
    const f = await fixture();
    const actor = { tenantId: f.tenantId, userId: f.ids.owner };
    for (const [key, id] of Object.entries(f.sys).filter(([k]) => k !== 'owner')) {
      const copy = await service().create(actor, { name: `Copy ${key}`, basedOnRoleId: id });
      expect(copy.basedOnRoleId).toBe(id);
    }
    // A retired key and audit.view at branch sit on a custom source.
    const stale = uuidv7();
    await withTenant(f.tenantId, async (tx) => {
      await tx.insert(roles).values({ id: stale, tenantId: f.tenantId, name: 'Stale' });
      await tx.insert(rolePermissions).values([
        { tenantId: f.tenantId, roleId: stale, permissionKey: 'chat.view', scope: 'branch' },
        { tenantId: f.tenantId, roleId: stale, permissionKey: 'retired.thing', scope: 'all' },
        { tenantId: f.tenantId, roleId: stale, permissionKey: 'audit.view', scope: 'branch' },
      ]);
    });
    const copy = await service().create(actor, { name: 'Stale 2', basedOnRoleId: stale });
    expect(copy.grants).toEqual([{ permission: 'chat.view', scope: 'branch' }]);
    const [entry] = await withTenant(f.tenantId, (tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.action, 'role.created'), eq(auditLogs.objectId, copy.id))),
    );
    expect(entry?.after).toMatchObject({ basedOnRoleId: stale });
  });

  it('the service itself refuses owner-only and invalid explicit grants with 422 INVALID_GRANT', async () => {
    const f = await fixture();
    const actor = { tenantId: f.tenantId, userId: f.ids.owner };
    // Bypass the request schema so the service's own canGrantRole check is what answers.
    const spy = vi
      .spyOn(roleCreateRequestSchema, 'safeParse')
      .mockImplementation(((v: unknown) => ({ success: true, data: v })) as never);
    try {
      for (const g of [
        grant('channel.connect', 'all'), // owner-only
        grant('audit.view', 'branch'), // not grantable
        grant('tenant.settings', 'branch'), // scope invalid for the permission
        grant('no.such.permission', 'all'), // unknown key
      ]) {
        await expect(
          code(service().create(actor, { name: 'X', grants: [g] } as never)),
        ).resolves.toBe('422 INVALID_GRANT');
      }
    } finally {
      spy.mockRestore();
    }
    expect(await count(f.tenantId, 'X')).toMatchObject({ roles: 0 });
  });

  it('refuses cloning the owner role, even by the owner', async () => {
    const f = await fixture();
    await expect(
      code(
        service().create(
          { tenantId: f.tenantId, userId: f.ids.owner },
          {
            name: 'Owner 2',
            basedOnRoleId: f.sys.owner,
          },
        ),
      ),
    ).resolves.toBe('403 SYSTEM_ROLE_IMMUTABLE');
    expect(await count(f.tenantId, 'Owner 2')).toMatchObject({ roles: 0 });
  });

  it('authorization: no role.manage 403, branch manager within own scope ok, escalation 403, owner-only rejected by the request schema (400)', async () => {
    const f = await fixture();
    const body = (name: string, grants: Grants) => ({ name, grants }) as never;
    const mk = (userId: string, name: string, grants: Grants) =>
      service().create({ tenantId: f.tenantId, userId }, body(name, grants));
    const view = [grant('chat.view', 'branch')];
    await expect(code(mk(f.ids.sale, 'A', view))).resolves.toBe('403 PERMISSION_DENIED');
    await expect(code(mk(uuidv7(), 'A', view))).resolves.toBe('403 PERMISSION_DENIED'); // no such user
    await expect(code(mk(f.ids.mgr, 'B', view))).resolves.toBe(200);
    await expect(code(mk(f.ids.mgr, 'C', [grant('chat.view', 'all')]))).resolves.toBe(
      '403 ROLE_ESCALATION',
    );
    await expect(code(mk(f.ids.mgr, 'D', [grant('customer.export', 'branch')]))).resolves.toBe(
      '403 ROLE_ESCALATION',
    );
    await expect(code(mk(f.ids.owner, 'E', [grant('channel.connect', 'all')]))).resolves.toBe(
      '400 BAD_REQUEST',
    );
    // Clone of a role holding grants the manager lacks.
    await expect(
      code(
        service().create(
          { tenantId: f.tenantId, userId: f.ids.mgr },
          {
            name: 'F',
            basedOnRoleId: f.custom,
          },
        ),
      ),
    ).resolves.toBe('403 ROLE_ESCALATION');
    expect(await count(f.tenantId, 'F')).toMatchObject({ roles: 0 });
  });

  it('name collision is 409 ROLE_NAME_TAKEN (case-insensitive); concurrent creates: one wins', async () => {
    const f = await fixture();
    const actor = { tenantId: f.tenantId, userId: f.ids.owner };
    const input = (name: string) => ({ name, grants: [grant('chat.view', 'branch')] }) as never;
    await service().create(actor, input('Dup'));
    await expect(code(service().create(actor, input('dUP')))).resolves.toBe('409 ROLE_NAME_TAKEN');
    await expect(code(service().create(actor, input('Exporter')))).resolves.toBe(
      '409 ROLE_NAME_TAKEN',
    );
    const race = await Promise.all(
      [1, 2, 3].map(() => code(service().create(actor, input('Race')))),
    );
    expect(race.filter((r) => r === 200)).toHaveLength(1);
    expect(race.filter((r) => r === '409 ROLE_NAME_TAKEN')).toHaveLength(2);
    expect(await count(f.tenantId, 'Race')).toMatchObject({ roles: 1 });
  });

  it('an audit failure rolls back the role and its grants', async () => {
    const f = await fixture();
    const failing = service({ record: () => Promise.reject(new Error('audit down')) });
    const before = await count(f.tenantId, 'Rolled');
    await expect(
      failing.create({ tenantId: f.tenantId, userId: f.ids.owner }, {
        name: 'Rolled',
        grants: [grant('chat.view', 'branch')],
      } as never),
    ).rejects.toThrow('audit down');
    expect(await count(f.tenantId, 'Rolled')).toEqual({ roles: 0, grants: before.grants });
  });

  it('tenant isolation: a role of another tenant cannot be cloned (404)', async () => {
    const a = await fixture();
    const b = await fixture();
    await expect(
      code(
        service().create(
          { tenantId: a.tenantId, userId: a.ids.owner },
          {
            name: 'Steal',
            basedOnRoleId: b.custom,
          },
        ),
      ),
    ).resolves.toBe('404 NOT_FOUND');
    expect(await count(a.tenantId, 'Steal')).toMatchObject({ roles: 0 });
  });

  it('records role.created with ids and counts only (no name text)', async () => {
    const f = await fixture();
    const role = await service().create({ tenantId: f.tenantId, userId: f.ids.owner }, {
      name: 'Tên bí mật',
      grants: [grant('chat.view', 'branch')],
    } as never);
    const rows = await withTenant(f.tenantId, (tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.action, 'role.created'), eq(auditLogs.objectId, role.id))),
    );
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).not.toContain('Tên bí mật');
    expect(rows[0]).toMatchObject({ actorId: f.ids.owner, after: { name: 'changed' } });
  });
});
