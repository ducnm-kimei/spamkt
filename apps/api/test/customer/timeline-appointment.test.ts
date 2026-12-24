import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { type Permission } from '@spamkt/shared';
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
import { config, json, type Server, type SignedIn, signedIn } from '../support/session-http.js';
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
      sql`INSERT INTO customers (id, tenant_id, source, full_name) VALUES (${foreignCustomer}, ${tb}, 'manual', 'Tenant B')`,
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
      sql`INSERT INTO customers (id, tenant_id, source, full_name) VALUES (${uuid()}, ${ta}, 'manual', 'Lan 0912345678')`,
    );
    customerA = (
      await tx.execute<{ id: string }>(
        sql`SELECT id::text FROM customers WHERE tenant_id=${ta} AND full_name='Lan 0912345678'`,
      )
    ).rows[0]!.id;
    customerB = uuid();
    await tx.execute(
      sql`INSERT INTO customers (id, tenant_id, source, full_name) VALUES (${customerB}, ${ta}, 'manual', 'Mai')`,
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

describe('appointment timeline HTTP', () => {
  it('shows only permitted appointments without contact fields or notes', async () => {
    const path = `/customers/${customerA}/timeline?kinds=appointment`;
    const shown = await call('sale', path);
    expect(shown.status, shown.text).toBe(200);
    expect(json(shown.text).items).toMatchObject([
      {
        kind: 'appointment',
        id: appointmentA,
        serviceName: 'Treatment',
        source: 'staff',
        status: 'pending',
      },
    ]);
    const item = (json(shown.text).items as Record<string, unknown>[])[0]!;
    expect(Object.keys(item).sort()).toEqual([
      'at',
      'id',
      'kind',
      'serviceName',
      'source',
      'status',
    ]);
    expect(shown.text).not.toContain('0912345678');
    expect(json((await call('approverNoView', path)).text).items).toEqual([]);
    const outsideOwn = await call('staff', `/customers/${customerB}/timeline?kinds=appointment`);
    expect(json(outsideOwn.text).items).toEqual([]);
    expect((await call('tenantB', path)).status).toBe(404);
  });
  it('paginates appointments interleaved with notes at the same instant', async () => {
    const note = uuid();
    await withTenant(ta, async (tx) => {
      // spa_app cannot insert created_at; both rows use the transaction's now().
      await tx.execute(sql`INSERT INTO customer_notes
        (id, tenant_id, customer_id, author_user_id, body)
        VALUES (${note}, ${ta}, ${customerA}, ${actors.owner.userId}, 'Note')`);
      await tx.execute(sql`UPDATE appointments SET starts_at = now(),
        ends_at = now() + interval '30 minutes', blocked_until = now() + interval '30 minutes'
        WHERE id = ${appointmentA}`);
    });
    const path = `/customers/${customerA}/timeline?kinds=appointment,customer_note&limit=1`;
    const first = await call('owner', path);
    expect(first.status, first.text).toBe(200);
    expect(json(first.text).items).toMatchObject([{ kind: 'customer_note', id: note }]);
    const next = json(first.text).nextCursor as string;
    const second = await call('owner', `${path}&cursor=${next}`);
    expect(second.status, second.text).toBe(200);
    expect(json(second.text).items).toMatchObject([{ kind: 'appointment', id: appointmentA }]);
    expect(json(second.text).nextCursor).toBeNull();
  });
  it('names a walk-in by its source', async () => {
    const walkIn = uuid();
    await withTenant(ta, async (tx) => {
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id,
          service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
        SELECT ${walkIn}, tenant_id, customer_id, branch_id, service_id, performer_user_id,
          now() - interval '2 days', now() - interval '2 days' + interval '30 minutes',
          now() - interval '2 days' + interval '30 minutes', 'completed', 'walk_in', created_by
        FROM appointments WHERE id = ${appointmentA}`);
    });
    const shown = await call('sale', `/customers/${customerA}/timeline?kinds=appointment`);
    expect(shown.status, shown.text).toBe(200);
    expect(json(shown.text).items).toMatchObject([
      { id: appointmentA, source: 'staff' },
      { id: walkIn, source: 'walk_in' },
    ]);
  });
});
