import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { utcMsToLocal } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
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

type Key = 'owner' | 'manager' | 'register' | 'registerB' | 'none' | 'foreign';
let server: Server;
let tenant: string;
let foreignTenant: string;
let A: string;
let B: string;
let actors: Record<Key, SignedIn>;

const path = (branch = A) => `/branches/${branch}/time-off`;
const futureDate = (days: number) =>
  new Date(Date.parse(utcMsToLocal(Date.now()).date) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
const call = (key: Key, method: string, url: string, body?: unknown) =>
  send(
    server.port,
    method,
    `${key === 'foreign' ? 'foreign' : 'timeoff'}.spa.localhost:${server.port}`,
    url,
    {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
const allDay = (
  fromDate = futureDate(30),
  toDate = fromDate,
  extra: Record<string, unknown> = {},
) => ({ allDay: true, fromDate, toDate, ...extra });

beforeAll(async () => {
  [tenant, foreignTenant] = [await createTestTenant(), await createTestTenant()];
  const entries: [Key, SignedIn][] = [];
  for (const key of ['owner', 'manager', 'register', 'registerB', 'none', 'foreign'] as const)
    entries.push([
      key,
      await signedIn(key === 'foreign' ? foreignTenant : tenant, `Time off ${key}`),
    ]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B] = [uuid(), uuid()];

  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: tenant, name: 'A' },
      { id: B, tenantId: tenant, name: 'B' },
    ]);
    const ids = await seedSystemRoles(tx, tenant);
    const managerRole = uuid();
    const registerRole = uuid();
    const viewRole = uuid();
    await tx.insert(roles).values([
      { id: managerRole, tenantId: tenant, name: `Time manager ${managerRole}` },
      { id: registerRole, tenantId: tenant, name: `Time register ${registerRole}` },
      { id: viewRole, tenantId: tenant, name: `Time view ${viewRole}` },
    ]);
    await tx.insert(rolePermissions).values([
      {
        tenantId: tenant,
        roleId: managerRole,
        permissionKey: 'shift.manage',
        scope: 'branch',
      },
      {
        tenantId: tenant,
        roleId: registerRole,
        permissionKey: 'shift.register',
        scope: 'own',
      },
      { tenantId: tenant, roleId: viewRole, permissionKey: 'shift.view', scope: 'own' },
    ]);
    await tx.insert(userBranchRoles).values([
      { tenantId: tenant, userId: actors.owner.userId, roleId: ids.owner, branchId: null },
      { tenantId: tenant, userId: actors.manager.userId, roleId: managerRole, branchId: A },
      { tenantId: tenant, userId: actors.register.userId, roleId: registerRole, branchId: A },
      { tenantId: tenant, userId: actors.register.userId, roleId: registerRole, branchId: B },
      { tenantId: tenant, userId: actors.registerB.userId, roleId: registerRole, branchId: B },
      { tenantId: tenant, userId: actors.registerB.userId, roleId: viewRole, branchId: A },
    ]);
    for (const branchId of [A, B])
      for (const key of ['manager', 'register'] as const)
        await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
          VALUES (${tenant}::uuid, ${branchId}::uuid, ${actors[key].userId}::uuid)`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${tenant}::uuid, ${A}::uuid, ${actors.owner.userId}::uuid),
        (${tenant}::uuid, ${A}::uuid, ${actors.registerB.userId}::uuid)`);
  });

  await withTenant(foreignTenant, async (tx) => {
    const ids = await seedSystemRoles(tx, foreignTenant);
    await tx.insert(userBranchRoles).values({
      tenantId: foreignTenant,
      userId: actors.foreign.userId,
      roleId: ids.owner,
      branchId: null,
    });
  });

  const app = await createApp(config, createLogger('silent'), [], {
    tenantResolver: {
      resolve: async (req) => (req.headers.host?.startsWith('foreign') ? foreignTenant : tenant),
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);

afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('time-off HTTP', () => {
  it('enforces permissions, branch scope and tenant isolation', async () => {
    expect(codeOf(await call('none', 'POST', path(), allDay()))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call('none', 'POST', path(), { unexpected: true }))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(
      codeOf(await call('none', 'GET', `${path()}?from=${futureDate(30)}&to=${futureDate(31)}`)),
    ).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call('none', 'POST', `${path()}/${uuid()}/cancel`, { version: 1 }))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(
      codeOf(
        await call(
          'register',
          'POST',
          path(),
          allDay(futureDate(30), futureDate(30), { userId: actors.manager.userId }),
        ),
      ),
    ).toBe('404 NOT_FOUND');
    expect(
      codeOf(
        await call(
          'manager',
          'POST',
          path(B),
          allDay(futureDate(30), futureDate(30), { userId: actors.register.userId }),
        ),
      ),
    ).toBe('404 NOT_FOUND');
    expect(codeOf(await call('foreign', 'POST', path(), allDay()))).toBe('404 NOT_FOUND');
    expect(
      codeOf(
        await call(
          'manager',
          'GET',
          `/branches/${uuid()}/time-off?from=${futureDate(30)}&to=${futureDate(31)}`,
        ),
      ),
    ).toBe('404 NOT_FOUND');
  });

  it('requires the register scope to cover the branch for create, list, and cancel', async () => {
    const date = futureDate(30);
    expect(codeOf(await call('registerB', 'POST', path(), allDay(date)))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('registerB', 'GET', `${path()}?from=${date}&to=${date}`))).toBe(
      '404 NOT_FOUND',
    );
    const managerCreated = await call(
      'manager',
      'POST',
      path(),
      allDay(date, date, { userId: actors.registerB.userId }),
    );
    expect(managerCreated.status, managerCreated.text).toBe(201);
    expect(
      codeOf(
        await call('registerB', 'POST', `${path()}/${json(managerCreated.text).id}/cancel`, {
          version: 1,
        }),
      ),
    ).toBe('404 NOT_FOUND');
  });

  it('creates pending self requests, manager-approved requests, and writes clean history/audit/outbox', async () => {
    const reason = `private ${uuid()}`;
    const own = await call(
      'register',
      'POST',
      path(),
      allDay(futureDate(30), futureDate(30), { reason }),
    );
    expect(own.status, own.text).toBe(201);
    expect(json(own.text)).toMatchObject({
      status: 'pending',
      allDay: true,
      reason,
      version: 1,
    });
    const ownRange = json(own.text) as { startsAt: string; endsAt: string };
    expect(Date.parse(ownRange.endsAt) - Date.parse(ownRange.startsAt)).toBe(86_400_000);
    const managed = await call(
      'manager',
      'POST',
      path(),
      allDay(futureDate(32), futureDate(32), { userId: actors.register.userId, reason }),
    );
    expect(managed.status, managed.text).toBe(201);
    expect(json(managed.text)).toMatchObject({
      status: 'approved',
      decidedBy: actors.manager.userId,
    });
    expect(
      codeOf(
        await call('register', 'POST', `${path()}/${json(managed.text).id}/cancel`, { version: 1 }),
      ),
    ).toBe('409 INVALID_TRANSITION');
    const persisted = await withTenant(tenant, async (tx) => ({
      history: (
        await tx.execute(sql`SELECT to_status FROM time_off_request_history
            WHERE request_id IN (${json(own.text).id}::uuid, ${json(managed.text).id}::uuid)`)
      ).rows,
      audit: (
        await tx.execute(sql`SELECT after FROM audit_logs
            WHERE object_id IN (${json(own.text).id}::uuid, ${json(managed.text).id}::uuid)`)
      ).rows,
      outbox: (
        await tx.execute(sql`SELECT payload FROM outbox_events WHERE event_type = 'time_off.decided'
            AND payload->>'requestId' = ${json(managed.text).id}`)
      ).rows,
    }));
    expect(persisted.history).toHaveLength(2);
    expect(JSON.stringify(persisted)).not.toContain(reason);
    expect(persisted.outbox).toHaveLength(1);
  });

  it('lists own requests to staff and all branch requests to managers', async () => {
    const selfRowsBefore = await withTenant(tenant, (tx) =>
      tx.execute(sql`SELECT id FROM time_off_requests
        WHERE branch_id = ${A}::uuid AND user_id = ${actors.manager.userId}::uuid`),
    );
    const managerSelf = await call('manager', 'POST', path(), allDay(futureDate(34)));
    expect(codeOf(managerSelf)).toBe('403 PERMISSION_DENIED');
    const selfRowsAfter = await withTenant(tenant, (tx) =>
      tx.execute(sql`SELECT id FROM time_off_requests
        WHERE branch_id = ${A}::uuid AND user_id = ${actors.manager.userId}::uuid`),
    );
    expect(selfRowsAfter.rows).toHaveLength(0);
    expect(selfRowsAfter.rows).toEqual(selfRowsBefore.rows);

    const managerRequest = await call(
      'manager',
      'POST',
      path(),
      allDay(futureDate(34), futureDate(34), { userId: actors.owner.userId }),
    );
    expect(managerRequest.status, managerRequest.text).toBe(201);
    const from = futureDate(25);
    const to = futureDate(50);
    const ownList = await call('register', 'GET', `${path()}?from=${from}&to=${to}`);
    const managerList = await call('manager', 'GET', `${path()}?from=${from}&to=${to}`);
    expect(ownList.status, ownList.text).toBe(200);
    expect(
      (json(ownList.text).items as { userId: string }[]).every(
        (item) => item.userId === actors.register.userId,
      ),
    ).toBe(true);
    expect((json(managerList.text).items as unknown[]).length).toBeGreaterThan(
      (json(ownList.text).items as unknown[]).length,
    );
    expect(ownList.headers['cache-control']).toBe('no-store');
  });

  it('validates range and cancels only pending requests with optimistic versioning', async () => {
    for (const body of [
      allDay(futureDate(60), futureDate(123)),
      allDay(futureDate(60), futureDate(60), { reason: 'x'.repeat(501) }),
    ])
      expect(codeOf(await call('register', 'POST', path(), body))).toBe('400 BAD_REQUEST');
    expect(codeOf(await call('register', 'POST', path(), allDay('2020-01-01')))).toBe(
      '422 TIME_OFF_IN_PAST',
    );
    const request = await call('register', 'POST', path(), allDay(futureDate(40)));
    expect(request.status, request.text).toBe(201);
    const id = json(request.text).id as string;
    expect(codeOf(await call('register', 'POST', `${path()}/${id}/cancel`, { version: 2 }))).toBe(
      '409 VERSION_CONFLICT',
    );
    const cancelled = await call('register', 'POST', `${path()}/${id}/cancel`, { version: 1 });
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(json(cancelled.text)).toMatchObject({ status: 'cancelled', version: 2 });
    expect(codeOf(await call('register', 'POST', `${path()}/${id}/cancel`, { version: 2 }))).toBe(
      '409 INVALID_TRANSITION',
    );
  });

  it('blocks active overlaps across branches but ignores cancelled requests', async () => {
    const date = futureDate(50);
    const pending = await call('register', 'POST', path(), allDay(date));
    expect(pending.status, pending.text).toBe(201);
    expect(
      codeOf(
        await call(
          'owner',
          'POST',
          path(B),
          allDay(date, date, { userId: actors.register.userId }),
        ),
      ),
    ).toBe('409 TIME_OFF_OVERLAP');
    const id = json(pending.text).id as string;
    const cancelled = await call('register', 'POST', `${path()}/${id}/cancel`, { version: 1 });
    expect(cancelled.status, cancelled.text).toBe(200);
    const afterCancel = await call(
      'owner',
      'POST',
      path(B),
      allDay(date, date, { userId: actors.register.userId }),
    );
    expect(afterCancel.status, afterCancel.text).toBe(201);
    expect(json(afterCancel.text).status).toBe('approved');
  });
});
