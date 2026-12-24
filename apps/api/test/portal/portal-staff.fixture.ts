// S11-06a: one tenant world for the staff portal routes (real HTTP, real RLS and permissions,
// Compose only). Wraps buildProfileWorld with the customer_app plan, an enabled portal and the
// extra roles/customers the scope, phone and limit cases need.
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { PLAN_FEATURE_CUSTOMER_APP, type Permission, type PermissionScope } from '@spamkt/shared';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { phoneBlindIndex } from '../../src/modules/customer/customer-write.service.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { asOwnerTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { signedIn, type SignedIn } from '../support/session-http.js';
import { buildProfileWorld, type Key } from '../customer/customer-profile-fixture.js';

export type StaffActor = Key | 'inviteBViewAll' | 'viewBInviteAll';
export const TERMS = 'terms-2026-12';

export async function portalStaffWorld() {
  const world = await buildProfileWorld('portal-staff');
  const { ta, tb, host, foreignHost, logs, k, B, C, phoneIdentityB } = world;
  const app = world.server.app;
  const crypto = app.get(CryptoService, { strict: false });
  const planWithApp = await createTestPlan(50, 500, {
    features: [PLAN_FEATURE_CUSTOMER_APP],
  });
  const planNoApp = await createTestPlan(50, 500, { features: [] });
  for (const [tenantId, userId] of [
    [ta, world.actors.owner.userId],
    [tb, world.actors.ownerT2.userId],
  ] as const) {
    await insertSubscription(tenantId, {
      planId: planWithApp,
      branchQuota: 50,
      userQuota: 500,
    });
    await withTenant(tenantId, (tx) =>
      tx.execute(sql`INSERT INTO portal_settings (tenant_id, enabled, display_name, terms_version, updated_by)
        VALUES (${tenantId}::uuid, true, 'Portal staff', ${TERMS}, ${userId}::uuid)`),
    );
  }
  const setPortalEnabled = (enabled: boolean) =>
    withTenant(ta, (tx) =>
      tx.execute(sql`UPDATE portal_settings SET enabled = ${enabled}, updated_at = now()
        WHERE tenant_id = ${ta}::uuid`),
    );
  const setPlanMissing = (missing: boolean) =>
    asOwnerTenant(ta, (client) =>
      client.query(
        'UPDATE subscriptions SET plan_id = $1, updated_at = now() WHERE tenant_id = $2',
        [missing ? planNoApp : planWithApp, ta],
      ),
    );

  const createStaff = async (
    name: string,
    grants: readonly { permission: Permission; scope: PermissionScope }[],
    branchId: string | null = null,
  ) => {
    const actor = await signedIn(ta, name);
    const roleId = uuidv7();
    await withTenant(ta, async (tx) => {
      await lockRbacRevision(tx);
      await tx.insert(roles).values({
        id: roleId,
        tenantId: ta,
        name: `${name} ${roleId}`,
        createdBy: world.actors.owner.userId,
      });
      if (grants.length > 0)
        await tx.insert(rolePermissions).values(
          grants.map(({ permission, scope }) => ({
            tenantId: ta,
            roleId,
            permissionKey: permission,
            scope,
          })),
        );
      await tx.insert(userBranchRoles).values({
        tenantId: ta,
        userId: actor.userId,
        roleId,
        branchId,
      });
    });
    return {
      actor,
      removeGrants: async () => {
        await withTenant(ta, async (tx) => {
          await lockRbacRevision(tx);
          await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, roleId));
        });
        await app.get(PermissionCache, { strict: false }).invalidate(ta, [actor.userId]);
      },
    };
  };

  const inviteBViewAll = await createStaff(
    'Portal invite B view all',
    [
      { permission: 'customer.portal_invite', scope: 'branch' },
      { permission: 'customer.view', scope: 'all' },
    ],
    B,
  );
  const viewBInviteAll = await createStaff(
    'Portal view B invite all',
    [
      { permission: 'customer.view', scope: 'branch' },
      { permission: 'customer.portal_invite', scope: 'all' },
    ],
    B,
  );

  const makeCustomerWithPhone = async (phone: string, fullName = 'Portal Staff Customer') => {
    const customerId = uuidv7();
    const identityId = uuidv7();
    await withTenant(ta, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${customerId}::uuid, ${ta}::uuid, 'manual', ${fullName})`);
      const bidx = await phoneBlindIndex(crypto, tx, ta, phone);
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, value, value_bidx)
        VALUES (${identityId}::uuid, ${ta}::uuid, ${customerId}::uuid, 'phone', ${phone}, ${bidx})`);
    });
    return { customerId, identityId, phone };
  };

  const twoPhoneCustomerId = uuidv7();
  const twoPhones = ['+84912345011', '+84912345012'] as const;
  const twoPhoneIdentityIds = [uuidv7(), uuidv7()] as const;
  await withTenant(ta, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${twoPhoneCustomerId}::uuid, ${ta}::uuid, 'manual', 'Two phones')`);
    for (let i = 0; i < 2; i += 1) {
      const phone = twoPhones[i]!;
      const bidx = await phoneBlindIndex(crypto, tx, ta, phone);
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, value, value_bidx)
        VALUES (${twoPhoneIdentityIds[i]!}::uuid, ${ta}::uuid, ${twoPhoneCustomerId}::uuid,
          'phone', ${phone}, ${bidx})`);
    }
  });
  const actors: Record<StaffActor, SignedIn> = {
    ...world.actors,
    inviteBViewAll: inviteBViewAll.actor,
    viewBInviteAll: viewBInviteAll.actor,
  };
  const callAs = (actor: SignedIn, method: string, path: string, body?: unknown) =>
    send(world.server.port, method, `${host}:${world.server.port}`, path, {
      headers: { authorization: `Bearer ${actor.token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const call = (key: StaffActor, method: string, path: string, body?: unknown) =>
    send(
      world.server.port,
      method,
      `${key === 'ownerT2' ? foreignHost : host}:${world.server.port}`,
      path,
      {
        headers: { authorization: `Bearer ${actors[key].token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );

  // S24-03a2: the issue reply no longer carries the code; read it back through the audited reveal.
  const revealCode = async (key: StaffActor, customerId: string, codeId: string) => {
    const reply = await call(
      key,
      'POST',
      `/customers/${customerId}/portal/code/${codeId}/reveal`,
      {},
    );
    if (reply.status !== 200) throw new Error(`reveal ${reply.status}: ${reply.text}`);
    return (JSON.parse(reply.text) as { code: string }).code;
  };

  return {
    world,
    app,
    ta,
    tb,
    host,
    foreignHost,
    logs,
    B,
    C,
    actors,
    k: { ...k, kTwo: twoPhoneCustomerId },
    phoneIdentityB,
    twoPhones: {
      customerId: twoPhoneCustomerId,
      identityIds: twoPhoneIdentityIds,
      phones: twoPhones,
    },
    call,
    callAs,
    revealCode,
    createStaff,
    makeCustomerWithPhone,
    setPortalEnabled,
    setPlanMissing,
    crypto,
    close: async () => {
      await world.server.app.close();
      await closeDatabase();
    },
  };
}

export type PortalStaffWorld = Awaited<ReturnType<typeof portalStaffWorld>>;
