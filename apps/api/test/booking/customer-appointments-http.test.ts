import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { type Permission, maskPhone } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  branchPerformers,
  branchServices,
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
} from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key =
  'owner' | 'manager' | 'sale' | 'staff' | 'noView' | 'phoneBranch' | 'approverNoView' | 'tenantB';
const host = Object.fromEntries(
  (['a', 'b'] as const).map((key) => [key, `appt-${key}-${uuidv7()}.spa.localhost`]),
) as Record<'a' | 'b', string>;
let server: Server;
let ta: string;
let tb: string;
let branchA: string;
let branchB: string;
let actors: Record<Key, SignedIn>;
const tenantFor = (key: Key) => (key === 'tenantB' ? tb : ta);
const hostFor = (key: Key) => (key === 'tenantB' ? host.b : host.a);
const call = (key: Key, path: string, extraHeaders: Record<string, string> = {}) =>
  send(server.port, 'GET', `${hostFor(key)}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors[key].token}`], ...Object.entries(extraHeaders)],
  });
const uuid = () => uuidv7();
let appointmentA: string;
let customerA: string;
let customerB: string;

async function grant(
  tenantId: string,
  userId: string,
  branchId: string | null,
  grants: [Permission, 'all' | 'branch' | 'assigned' | 'own'][],
) {
  await withTenant(tenantId, async (tx) => {
    const roleId = uuid();
    await tx.insert(roles).values({ id: roleId, tenantId, name: `Test ${roleId}` });
    await tx
      .insert(rolePermissions)
      .values(grants.map(([permissionKey, scope]) => ({ tenantId, roleId, permissionKey, scope })));
    await tx.insert(userBranchRoles).values({ tenantId, userId, roleId, branchId });
  });
}

beforeAll(async () => {
  ta = await createTestTenant();
  tb = await createTestTenant();
  const keys: Key[] = [
    'owner',
    'manager',
    'sale',
    'staff',
    'noView',
    'phoneBranch',
    'approverNoView',
    'tenantB',
  ];
  actors = Object.fromEntries(
    await Promise.all(
      keys.map(async (key) => [key, await signedIn(tenantFor(key), `Appointment ${key}`)]),
    ),
  ) as Record<Key, SignedIn>;
  branchA = uuid();
  branchB = uuid();
  await withTenant(ta, async (tx) => {
    await tx.insert(branches).values([
      { id: branchA, tenantId: ta, name: 'A' },
      { id: branchB, tenantId: ta, name: 'B' },
    ]);
    const system = await seedSystemRoles(tx, ta);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: ta, userId: actors.owner.userId, roleId: system.owner, branchId: null });
  });
  await grant(ta, actors.manager.userId, branchA, [
    ['appointment.view', 'branch'],
    ['appointment.approve', 'branch'],
    ['customer.view', 'branch'],
  ]);
  await grant(ta, actors.sale.userId, branchA, [
    ['appointment.view', 'assigned'],
    ['customer.view', 'assigned'],
  ]);
  await grant(ta, actors.staff.userId, branchA, [
    ['appointment.view', 'own'],
    ['appointment.approve', 'branch'],
    ['customer.view', 'all'],
  ]);
  await grant(ta, actors.noView.userId, null, [['appointment.create', 'all']]);
  await grant(ta, actors.phoneBranch.userId, branchA, [
    ['appointment.view', 'all'],
    ['customer.view', 'assigned'],
    ['customer.phone.full', 'branch'],
  ]);
  await grant(ta, actors.approverNoView.userId, branchA, [['customer.view', 'all']]);
  await withTenant(tb, async (tx) => {
    const branch = uuid();
    await tx.insert(branches).values({ id: branch, tenantId: tb, name: 'B' });
    const system = await seedSystemRoles(tx, tb);
    await tx.insert(userBranchRoles).values({
      tenantId: tb,
      userId: actors.tenantB.userId,
      roleId: system.owner,
      branchId: null,
    });
    const serviceId = uuid();
    await tx.execute(
      sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes) VALUES (${serviceId}, ${tb}, 'Other', 30, 0)`,
    );
    await tx.insert(branchServices).values({ tenantId: tb, branchId: branch, serviceId });
    await tx
      .insert(branchPerformers)
      .values({ tenantId: tb, branchId: branch, userId: actors.tenantB.userId });
    const foreignCustomer = uuid();
    await tx.execute(
      sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name) VALUES (${foreignCustomer}, ${tb}, ${branch}, 'manual', 'Tenant B')`,
    );
    const foreignAppointment = uuid();
    await tx.execute(
      sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by) VALUES (${foreignAppointment}, ${tb}, ${foreignCustomer}, ${branch}, ${serviceId}, ${actors.tenantB.userId}, now()+interval '1 day', now()+interval '1 day 30 minutes', now()+interval '1 day 30 minutes', 'pending', 'staff', ${actors.tenantB.userId})`,
    );
  });
  await withTenant(ta, async (tx) => {
    const serviceId = uuid();
    await tx.execute(
      sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes) VALUES (${serviceId}, ${ta}, 'Treatment', 30, 0)`,
    );
    await tx.insert(branchServices).values([
      { tenantId: ta, branchId: branchA, serviceId },
      { tenantId: ta, branchId: branchB, serviceId },
    ]);
    await tx.insert(branchPerformers).values([
      { tenantId: ta, branchId: branchA, userId: actors.staff.userId },
      { tenantId: ta, branchId: branchB, userId: actors.owner.userId },
    ]);
    await tx.execute(
      sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name) VALUES (${uuid()}, ${ta}, ${branchA}, 'manual', 'Lan 0912345678')`,
    );
    customerA = (
      await tx.execute<{ id: string }>(
        sql`SELECT id::text FROM customers WHERE tenant_id=${ta} AND full_name='Lan 0912345678'`,
      )
    ).rows[0]!.id;
    customerB = uuid();
    await tx.execute(
      sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name) VALUES (${customerB}, ${ta}, ${branchB}, 'manual', 'Mai')`,
    );
    for (const [branchId, performer, status, appointmentCustomer] of [
      [branchA, actors.staff.userId, 'pending', customerA],
      [branchB, actors.owner.userId, 'pending', customerB],
    ] as const) {
      const id = uuid();
      if (branchId === branchA) appointmentA = id;
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by, contact_name, contact_phone_e164, customer_note, internal_note)
        VALUES (${id}, ${ta}, ${appointmentCustomer}, ${branchId}, ${serviceId}, ${performer}, now()+interval '1 day', now()+interval '1 day 30 minutes', now()+interval '1 day 30 minutes', ${status}, 'staff', ${actors.owner.userId}, 'Lan 0912345678', '+84912345678', 'Ghi chu 0912345678', 'Noi bo 0912345678')`);
    }
    await tx.execute(
      sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES (${ta}, ${customerA}, ${actors.sale.userId}, 'sale')`,
    );
  });
  const app = await createApp(config, createLogger('debug', { write: () => undefined }), [], {
    tenantResolver: {
      resolve: async (req) => ((req.headers.host ?? '').startsWith(host.b) ? tb : ta),
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('customer appointments HTTP', () => {
  const path = (id: string, query = '') => `/customers/${id}/appointments${query}`;
  it('checks both permissions, customer scope, tenant and malformed ids', async () => {
    expect((await call('sale', path(customerA))).status).toBe(200);
    expect(codeOf(await call('sale', path(customerB)))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('noView', path(customerA)))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call('approverNoView', path(customerA)))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call('tenantB', path(customerA)))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('owner', path('invalid')))).toBe('404 NOT_FOUND');
  });
  it('intersects own scope, masks contact data and includes merged lineage with cursors', async () => {
    const merged = uuid();
    const second = uuid();
    await withTenant(ta, async (tx) => {
      await tx.execute(
        sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name, merged_into_id, merged_at) VALUES (${merged}, ${ta}, ${branchA}, 'manual', 'Source', ${customerA}, now())`,
      );
      await tx.execute(
        sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by) SELECT ${second}, tenant_id, ${merged}, branch_id, service_id, performer_user_id, starts_at+interval '2 days', ends_at+interval '2 days', blocked_until+interval '2 days', status, source, created_by FROM appointments WHERE id=${appointmentA}`,
      );
    });
    const first = await call('sale', path(customerA, '?limit=1'));
    expect(first.status, first.text).toBe(200);
    expect(json(first.text).items).toMatchObject([{ id: second }]);
    const next = json(first.text).nextCursor as string;
    expect(next).toBeTypeOf('string');
    const last = await call('sale', path(customerA, `?limit=1&cursor=${next}`));
    expect(json(last.text).items).toMatchObject([{ id: appointmentA }]);
    expect(json(last.text).nextCursor).toBeNull();
    expect(last.text).not.toContain('+84912345678');
    expect(last.text).not.toContain('0912345678');
    expect(last.text).toContain(maskPhone('+84912345678'));
    expect(last.text).not.toContain('customerId');
    expect(json((await call('staff', path(customerB))).text).items).toEqual([]);
    expect(json((await call('staff', path(customerA))).text).items).toHaveLength(2);
    expect(json((await call('sale', path(merged))).text).items).toHaveLength(2);
    expect(codeOf(await call('owner', path(customerA, '?limit=51')))).toBe('422 BAD_REQUEST');
    expect(codeOf(await call('owner', path(customerA, '?cursor=invalid')))).toBe('422 BAD_REQUEST');
  });
  it('does not expose another performer appointment of the same customer to own scope', async () => {
    const other = uuid();
    await withTenant(ta, (tx) =>
      tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
        SELECT ${other}, tenant_id, customer_id, ${branchB}, service_id, ${actors.owner.userId},
          starts_at+interval '5 days', ends_at+interval '5 days', blocked_until+interval '5 days',
          status, source, created_by FROM appointments WHERE id=${appointmentA}`),
    );
    const own = await call('staff', path(customerA));
    const assigned = await call('sale', path(customerA));
    expect(own.status, own.text).toBe(200);
    expect(assigned.status, assigned.text).toBe(200);
    expect((json(own.text).items as { id: string }[]).map((item) => item.id)).not.toContain(other);
    expect((json(assigned.text).items as { id: string }[]).map((item) => item.id)).toContain(other);
  });
});
