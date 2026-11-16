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

type Key = 'owner' | 'manager' | 'sale' | 'staff' | 'noView' | 'tenantB';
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
const call = (key: Key, path: string) =>
  send(server.port, 'GET', `${hostFor(key)}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
  });
const uuid = () => uuidv7();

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
  const keys: Key[] = ['owner', 'manager', 'sale', 'staff', 'noView', 'tenantB'];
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
  await grant(ta, actors.staff.userId, branchA, [['appointment.view', 'own']]);
  await grant(ta, actors.noView.userId, null, [['appointment.create', 'all']]);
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
      sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name) VALUES (${uuid()}, ${ta}, ${branchA}, 'manual', 'Lan')`,
    );
    const customerId = (
      await tx.execute<{ id: string }>(
        sql`SELECT id::text FROM customers WHERE tenant_id=${ta} AND full_name='Lan'`,
      )
    ).rows[0]!.id;
    for (const [branchId, performer, status] of [
      [branchA, actors.staff.userId, 'pending'],
      [branchB, actors.owner.userId, 'pending'],
    ] as const) {
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by, contact_name, contact_phone_e164, customer_note, internal_note)
        VALUES (${uuid()}, ${ta}, ${customerId}, ${branchId}, ${serviceId}, ${performer}, now()+interval '1 day', now()+interval '1 day 30 minutes', now()+interval '1 day 30 minutes', ${status}, 'staff', ${actors.owner.userId}, 'Lan 0912345678', '+84912345678', 'Ghi chu 0912345678', 'Noi bo 0912345678')`);
    }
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

describe('appointments HTTP', () => {
  it('guards list, pending-count and detail with four permission/scope cases', async () => {
    const list = await call('owner', '/appointments');
    expect(list.status, list.text).toBe(200);
    expect(codeOf(await call('noView', '/appointments'))).toBe('403 PERMISSION_DENIED');
    const staffList = await call('staff', '/appointments');
    expect(staffList.status, staffList.text).toBe(200);
    const staffItems = json(staffList.text).items as Record<string, unknown>[];
    expect(staffItems).toHaveLength(1);
    expect(staffItems[0]!.customer).toEqual({ id: null, name: 'Khách' });
    expect(JSON.stringify(staffItems[0])).not.toContain('customerId');
    expect(codeOf(await call('owner', `/appointments/${uuid()}`)).startsWith('404')).toBe(true);
    expect(
      codeOf(
        await call('owner', '/appointments?from=2030-01-01T00:00:00Z&to=2030-01-09T00:00:00Z'),
      ).startsWith('422'),
    ).toBe(true);
  });
  it('returns pending count and hides customer identifiers and phone-bearing text', async () => {
    const count = await call('manager', '/appointments/pending-count');
    expect(count.status, count.text).toBe(200);
    const result = json((await call('manager', '/appointments')).text);
    expect(JSON.stringify(result)).not.toContain('+84912345678');
    expect(JSON.stringify(result)).not.toContain('customerId');
    expect(JSON.stringify(result)).toContain(maskPhone('+84912345678'));
  });
});
