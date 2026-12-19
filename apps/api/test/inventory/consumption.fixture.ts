// S8-09: shared HTTP/RLS world for appointment consumption options, posting and deduction reads.
import type { AddressInfo } from 'node:net';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { PLAN_FEATURE_INVENTORY, type Permission, type PermissionScope } from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { expect } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { config, type SignedIn, signedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

export type ConsumptionActor =
  'owner' | 'mgrA' | 'mgrB' | 'tech' | 'tech2' | 'doctor' | 'sale' | 'ownerB' | 'ownerC';
type EditableConsumptionActor = Exclude<ConsumptionActor, 'owner' | 'ownerB' | 'ownerC'>;
type ConsumptionGrant = { permission: Permission; scope: PermissionScope };
type CacheOption = { invalidateCache?: boolean };

export async function consumptionWorld(
  logging: { level?: LogLevel; destination?: DestinationStream } = {},
) {
  const [ta, tb, tc] = await Promise.all([
    createTestTenant(),
    createTestTenant(),
    createTestTenant(),
  ]);
  const hosts = {
    a: `consume-${uuidv7()}.spa.localhost`,
    b: `consume-b-${uuidv7()}.spa.localhost`,
    c: `consume-c-${uuidv7()}.spa.localhost`,
  };
  const tenantByHost: Record<string, string> = { [hosts.a]: ta, [hosts.b]: tb, [hosts.c]: tc };
  const actors = {} as Record<ConsumptionActor, SignedIn>;
  const branchA = uuidv7();
  const branchB = uuidv7();
  const inventoryPlan = await createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] });
  const emptyPlan = await createTestPlan(3, 10, { features: [] });
  for (const tenantId of [ta, tb, tc]) {
    await insertSubscription(tenantId, {
      planId: tenantId === tc ? emptyPlan : inventoryPlan,
      branchQuota: 3,
      userQuota: 10,
    });
    const a = tenantId === ta ? branchA : uuidv7();
    const b = tenantId === ta ? branchB : uuidv7();
    await withTenant(tenantId, (tx) =>
      tx.insert(branches).values([
        { id: a, tenantId, name: 'Branch A' },
        { id: b, tenantId, name: 'Branch B' },
      ]),
    );
    const roles = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
    const people =
      tenantId === ta
        ? ([
            ['owner', 'owner'],
            ['mgrA', 'manager'],
            ['mgrB', 'manager'],
            ['tech', 'technician'],
            ['tech2', 'technician'],
            ['doctor', 'doctor'],
            ['sale', 'sale'],
          ] as const)
        : tenantId === tb
          ? ([['ownerB', 'owner']] as const)
          : ([['ownerC', 'owner']] as const);
    for (const [key, role] of people) {
      actors[key] = await signedIn(tenantId, `Consumption ${key}`);
      await withTenant(tenantId, (tx) =>
        tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key].userId,
          roleId: roles[role],
          branchId: role === 'owner' ? null : key === 'mgrB' ? b : a,
        }),
      );
    }
  }

  const service = uuidv7();
  const p1 = uuidv7();
  const p2 = uuidv7();
  const p3 = uuidv7();
  const whA = uuidv7();
  const whArch = uuidv7();
  const whB = uuidv7();
  const central = uuidv7();
  const c1 = uuidv7();
  const customerCanary = 'PRIVATE-CONSUMPTION-CUSTOMER';
  const appointmentIds = {
    apptA1: uuidv7(),
    apptA2: uuidv7(),
    apptB: uuidv7(),
    apptConfirmed: uuidv7(),
    apptCheckedIn: uuidv7(),
    apptCompleted: uuidv7(),
  };
  await withTenant(ta, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${service}::uuid, current_setting('app.tenant_id')::uuid, 'Consumption service', 30, 0)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES
      (${ta}::uuid, ${branchA}::uuid, ${service}::uuid),
      (${ta}::uuid, ${branchB}::uuid, ${service}::uuid)`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES
      (${ta}::uuid, ${branchA}::uuid, ${actors.tech.userId}::uuid),
      (${ta}::uuid, ${branchA}::uuid, ${actors.tech2.userId}::uuid),
      (${ta}::uuid, ${branchB}::uuid, ${actors.tech2.userId}::uuid)`);
    for (const [id, code, baseUnit] of [
      [p1, 'P1', 'ml'],
      [p2, 'P2', 'ea'],
      [p3, 'P3', 'ea'],
    ] as const)
      await tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
        VALUES (${id}::uuid, ${ta}::uuid, ${code}, ${`Consumption ${code}`}, 'consumable', ${baseUnit}, ${actors.owner.userId}::uuid)`);
    await tx.execute(sql`INSERT INTO product_units (id, tenant_id, product_id, name, factor)
      VALUES (${uuidv7()}::uuid, ${ta}::uuid, ${p1}::uuid, 'box', 10)`);
    await tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name, is_default) VALUES
      (${whA}::uuid, ${ta}::uuid, ${branchA}::uuid, 'Consumption A', true),
      (${whArch}::uuid, ${ta}::uuid, ${branchA}::uuid, 'Archived A', false),
      (${whB}::uuid, ${ta}::uuid, ${branchB}::uuid, 'Consumption B', false),
      (${central}::uuid, ${ta}::uuid, NULL, 'Consumption central', false)`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${c1}::uuid, ${ta}::uuid, 'manual', ${customerCanary})`);
    await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
      VALUES (${ta}::uuid, ${c1}::uuid, ${actors.tech2.userId}::uuid, 'sale')`);
    const appointments = [
      [appointmentIds.apptA1, branchA, actors.tech.userId, 'in_progress'],
      [appointmentIds.apptA2, branchA, actors.tech2.userId, 'in_progress'],
      [appointmentIds.apptB, branchB, actors.tech2.userId, 'in_progress'],
      [appointmentIds.apptConfirmed, branchA, actors.tech.userId, 'confirmed'],
      [appointmentIds.apptCheckedIn, branchA, actors.tech.userId, 'checked_in'],
      [appointmentIds.apptCompleted, branchA, actors.tech.userId, 'completed'],
    ] as const;
    for (const [index, [id, branch, performer, status]] of appointments.entries()) {
      const start = new Date(Date.now() + (index + 1) * 86_400_000);
      const end = new Date(start.getTime() + 30 * 60_000);
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
        performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by,
        contact_name, contact_phone_e164)
        VALUES (${id}::uuid, ${ta}::uuid, ${c1}::uuid, ${branch}::uuid, ${service}::uuid,
          ${performer}::uuid, ${start}, ${end}, ${end}, ${status}, 'staff',
          ${actors.owner.userId}::uuid, ${customerCanary}, '+84901234567')`);
    }
  });

  const app = await createApp(
    config,
    createLogger(logging.level ?? 'warn', logging.destination ?? { write: () => undefined }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => tenantByHost[(req.headers.host ?? '').split(':')[0]!] ?? ta,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;
  /** The Host header value (name:port) of an actor's tenant. */
  const hostOf = (key: ConsumptionActor) =>
    `${key === 'ownerB' ? hosts.b : key === 'ownerC' ? hosts.c : hosts.a}:${port}`;
  const call = (
    key: ConsumptionActor,
    method: string,
    path: string,
    payload?: unknown,
    idempotencyKey?: string,
  ) =>
    send(port, method, hostOf(key), path, {
      lines: [
        ['authorization', `Bearer ${actors[key].token}`],
        ...(idempotencyKey === undefined ? [] : [['Idempotency-Key', idempotencyKey] as const]),
      ],
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
  const get = (key: ConsumptionActor, path: string) => call(key, 'GET', path);
  const post = (key: ConsumptionActor, path: string, payload?: unknown, idempotencyKey?: string) =>
    call(key, 'POST', path, payload, idempotencyKey);
  const setPermissions = async (
    key: EditableConsumptionActor,
    grants: readonly ConsumptionGrant[],
    branchIds: readonly string[],
    { retainExisting = false }: { retainExisting?: boolean } = {},
  ) => {
    const roleId = uuidv7();
    const actor = actors[key];
    const assignBranches = async (
      nextBranchIds: readonly string[],
      { invalidateCache = true }: CacheOption = {},
    ) => {
      await withTenant(ta, async (tx) => {
        await lockRbacRevision(tx);
        await tx
          .delete(userBranchRoles)
          .where(and(eq(userBranchRoles.userId, actor.userId), eq(userBranchRoles.roleId, roleId)));
        if (nextBranchIds.length)
          await tx.insert(userBranchRoles).values(
            nextBranchIds.map((branchId) => ({
              tenantId: ta,
              userId: actor.userId,
              branchId,
              roleId,
              createdBy: actors.owner.userId,
            })),
          );
      });
      if (invalidateCache) await app.get(PermissionCache).invalidate(ta, [actor.userId]);
    };
    await withTenant(ta, async (tx) => {
      await lockRbacRevision(tx);
      await tx.insert(roles).values({
        id: roleId,
        tenantId: ta,
        name: `Consumption fixture ${roleId}`,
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
      if (!retainExisting)
        await tx.delete(userBranchRoles).where(eq(userBranchRoles.userId, actor.userId));
      if (branchIds.length)
        await tx.insert(userBranchRoles).values(
          branchIds.map((branchId) => ({
            tenantId: ta,
            userId: actor.userId,
            branchId,
            roleId,
            createdBy: actors.owner.userId,
          })),
        );
    });
    await app.get(PermissionCache).invalidate(ta, [actor.userId]);
    return {
      roleId,
      setBranches: assignBranches,
      revoke: async (permission: Permission, { invalidateCache = true }: CacheOption = {}) => {
        await withTenant(ta, async (tx) => {
          await lockRbacRevision(tx);
          await tx
            .delete(rolePermissions)
            .where(
              and(
                eq(rolePermissions.roleId, roleId),
                eq(rolePermissions.permissionKey, permission),
              ),
            );
        });
        if (invalidateCache) await app.get(PermissionCache).invalidate(ta, [actor.userId]);
      },
    };
  };
  const setInventoryEnabled = async (enabled: boolean) =>
    asOwnerTenant(ta, (client) =>
      client.query(
        'UPDATE subscriptions SET plan_id = $2, updated_at = now() WHERE tenant_id = $1',
        [ta, enabled ? inventoryPlan : emptyPlan],
      ),
    );
  const norms = await call('owner', 'PUT', `/inventory/services/${service}/norms`, {
    expectedVersion: 0,
    lines: [
      { productId: p1, quantity: '10' },
      { productId: p2, quantity: '1' },
    ],
  });
  expect(norms.status, norms.text).toBe(200);
  const archive = await post('owner', `/inventory/warehouses/${whArch}/archive`);
  expect(archive.status, archive.text).toBe(200);
  for (const [kind, warehouseId, lines] of [
    [
      'receipt',
      whA,
      [
        {
          productId: p1,
          enteredUnit: 'ml',
          enteredQuantity: '5',
          lotCode: 'L1',
          expiryDate: '2027-06-30',
        },
        {
          productId: p1,
          enteredUnit: 'ml',
          enteredQuantity: '8',
          lotCode: 'L2',
          expiryDate: '2027-12-31',
        },
        { productId: p1, enteredUnit: 'ml', enteredQuantity: '3', lotCode: 'L0' },
        { productId: p3, enteredUnit: 'ea', enteredQuantity: '2', lotCode: 'L3' },
      ],
    ],
    ['disposal', whA, [{ productId: p1, enteredUnit: 'ml', enteredQuantity: '3', lotCode: 'L0' }]],
    ['receipt', whB, [{ productId: p1, enteredUnit: 'ml', enteredQuantity: '5', lotCode: 'LB' }]],
  ] as const) {
    const reply = await post(
      'owner',
      '/inventory/documents',
      { kind, warehouseId, lines },
      uuidv7(),
    );
    expect(reply.status, reply.text).toBe(201);
  }
  // Legacy no-lot stock (lot_code = '') is created by a stocktake, never by a receipt.
  const legacy = await post(
    'owner',
    '/inventory/documents',
    {
      kind: 'stocktake',
      warehouseId: whA,
      lines: [{ productId: p2, countedQuantity: '4' }],
    },
    uuidv7(),
  );
  expect(legacy.status, legacy.text).toBe(201);
  const snapshot = (appointmentId: string) =>
    withTenant(ta, async (tx) => {
      const { rows } = await tx.execute<{
        version: number;
        status: string;
        updatedAt: string;
        history: number;
        outbox: number;
      }>(sql`SELECT version, status, updated_at::text AS "updatedAt",
        (SELECT count(*)::int FROM appointment_status_history WHERE appointment_id = ${appointmentId}::uuid) AS history,
        (SELECT count(*)::int FROM outbox_events) AS outbox
        FROM appointments WHERE id = ${appointmentId}::uuid`);
      return rows[0]!;
    });
  return {
    ta,
    tb,
    tc,
    actors,
    branchA,
    branchB,
    service,
    p1,
    p2,
    p3,
    whA,
    whArch,
    whB,
    central,
    c1,
    customerCanary,
    ...appointmentIds,
    port,
    hostOf,
    call,
    get,
    post,
    setPermissions,
    setInventoryEnabled,
    snapshot,
    close: async () => {
      await app.close();
      await closeDatabase();
    },
  };
}
