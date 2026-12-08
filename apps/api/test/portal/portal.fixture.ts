import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { PLAN_FEATURE_CUSTOMER_APP, type Permission, type PermissionScope } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { createApp } from '../../src/app.module.js';
import { branches, roles, rolePermissions, userBranchRoles } from '../../src/db/schema/index.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { config, signedIn, type SignedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

export type PortalActor =
  'owner' | 'mgrA' | 'mgrB' | 'sale' | 'tech' | 'doctor' | 'ownerB' | 'ownerC';
export async function portalWorld() {
  const [ta, tb, tc] = await Promise.all([
    createTestTenant(),
    createTestTenant(),
    createTestTenant(),
  ]);
  const hosts = {
    a: `portal-${uuid()}.spa.localhost`,
    b: `portal-${uuid()}.spa.localhost`,
    c: `portal-${uuid()}.spa.localhost`,
  };
  const tenants: Record<string, string> = { [hosts.a]: ta, [hosts.b]: tb, [hosts.c]: tc };
  const plan = await createTestPlan(3, 10, { features: [PLAN_FEATURE_CUSTOMER_APP] });
  const emptyPlan = await createTestPlan(3, 10, { features: [] });
  const actors = {} as Record<PortalActor, SignedIn>;
  const branchA = uuid(),
    branchB = uuid(),
    foreignBranch = uuid(),
    archivedBranch = uuid();
  for (const tenantId of [ta, tb, tc]) {
    await insertSubscription(tenantId, {
      planId: tenantId === tc ? emptyPlan : plan,
      branchQuota: 3,
      userQuota: 10,
    });
    const a = tenantId === ta ? branchA : tenantId === tb ? foreignBranch : uuid();
    const b = tenantId === ta ? branchB : uuid();
    await withTenant(tenantId, (tx) =>
      tx.insert(branches).values([
        { id: a, tenantId, name: 'Branch A' },
        { id: b, tenantId, name: 'Branch B' },
        ...(tenantId === ta
          ? [
              {
                id: archivedBranch,
                tenantId,
                name: 'Archived',
                status: 'archived' as const,
                archivedAt: new Date(),
              },
            ]
          : []),
      ]),
    );
    const systemRoles = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
    const people =
      tenantId === ta
        ? ([
            ['owner', 'owner'],
            ['mgrA', 'manager'],
            ['mgrB', 'manager'],
            ['sale', 'sale'],
            ['tech', 'technician'],
            ['doctor', 'doctor'],
          ] as const)
        : tenantId === tb
          ? ([['ownerB', 'owner']] as const)
          : ([['ownerC', 'owner']] as const);
    for (const [key, role] of people) {
      actors[key] = await signedIn(tenantId, `Portal ${key}`);
      await withTenant(tenantId, (tx) =>
        tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key].userId,
          roleId: systemRoles[role],
          branchId: role === 'owner' ? null : key === 'mgrB' ? b : a,
        }),
      );
    }
  }
  const svc = uuid(),
    svcArchived = uuid(),
    foreignService = uuid();
  const description = `INTERNAL-DESC-${uuid()}`;
  const acctOk = uuid(),
    acctDown = uuid(),
    acctB = uuid();
  for (const tenantId of [ta, tb]) {
    await withTenant(tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO services (id, tenant_id, name, description, duration_minutes, cleanup_minutes)
        VALUES (${tenantId === ta ? svc : foreignService}::uuid, ${tenantId}::uuid, 'Portal service', ${description}, 30, 0)`);
      if (tenantId === ta)
        await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes, status, archived_at)
        VALUES (${svcArchived}::uuid, ${ta}::uuid, 'Archived', 30, 0, 'archived', now())`);
      for (const account of tenantId === ta ? [acctOk, acctDown] : [acctB])
        await tx.execute(sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
          VALUES (${account}::uuid, ${tenantId}::uuid, ${tenantId === ta ? branchA : foreignBranch}::uuid,
            'zalo_personal', ${actors[tenantId === ta ? 'owner' : 'ownerB'].userId}::uuid)`);
    });
    await asOwnerTenant(tenantId, (client) =>
      client.query("UPDATE channel_accounts SET session_state = 'connected' WHERE id = $1", [
        tenantId === ta ? acctOk : acctB,
      ]),
    );
  }
  const app = await createApp(config, createLogger('silent'), [], {
    tenantResolver: {
      resolve: async (req) => tenants[(req.headers.host ?? '').split(':')[0]!] ?? ta,
    },
  });
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;
  const call = (
    key: PortalActor,
    method: string,
    path = '/portal-settings',
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    send(
      port,
      method,
      `${key === 'ownerB' ? hosts.b : key === 'ownerC' ? hosts.c : hosts.a}:${port}`,
      path,
      {
        headers: { authorization: `Bearer ${actors[key].token}`, ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
  const setPermissions = async (
    key: 'mgrA' | 'mgrB' | 'sale',
    grants: readonly { permission: Permission; scope: PermissionScope }[],
  ) => {
    const roleId = uuid();
    const userId = actors[key].userId;
    await withTenant(ta, async (tx) => {
      await lockRbacRevision(tx);
      await tx.insert(roles).values({
        id: roleId,
        tenantId: ta,
        name: `Portal ${roleId}`,
        createdBy: actors.owner.userId,
      });
      if (grants.length)
        await tx.insert(rolePermissions).values(
          grants.map(({ permission, scope }) => ({
            tenantId: ta,
            roleId,
            permissionKey: permission,
            scope,
          })),
        );
      await tx.delete(userBranchRoles).where(eq(userBranchRoles.userId, userId));
      await tx.insert(userBranchRoles).values({ tenantId: ta, userId, roleId, branchId: null });
    });
    await app.get(PermissionCache).invalidate(ta, [userId]);
    return {
      revoke: async () => {
        await withTenant(ta, async (tx) => {
          await lockRbacRevision(tx);
          await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, roleId));
        });
        await app.get(PermissionCache).invalidate(ta, [userId]);
      },
    };
  };
  const snapshot = () =>
    withTenant(ta, async (tx) => ({
      settings: (await tx.execute(sql`SELECT * FROM portal_settings`)).rows,
      branches: (await tx.execute(sql`SELECT * FROM portal_branches ORDER BY branch_id`)).rows,
      services: (await tx.execute(sql`SELECT * FROM portal_services ORDER BY service_id`)).rows,
      audit: (
        await tx.execute(
          sql`SELECT after FROM audit_logs WHERE action = 'portal.settings_changed' ORDER BY created_at, id`,
        )
      ).rows,
    }));
  return {
    ta,
    tb,
    tc,
    actors,
    app,
    branchA,
    branchB,
    foreignBranch,
    archivedBranch,
    svc,
    svcArchived,
    foreignService,
    description,
    acctOk,
    acctDown,
    acctB,
    call,
    setPermissions,
    snapshot,
    close: async () => {
      await app.close();
      await closeDatabase();
    },
  };
}
