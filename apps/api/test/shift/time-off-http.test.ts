import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { utcMsToLocal } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuid } from 'uuid';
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

type Key = 'owner' | 'manager' | 'managerB' | 'register' | 'registerB' | 'none' | 'foreign';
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
  for (const key of [
    'owner',
    'manager',
    'managerB',
    'register',
    'registerB',
    'none',
    'foreign',
  ] as const)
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
      { tenantId: tenant, userId: actors.owner.userId, roleId: registerRole, branchId: A },
      { tenantId: tenant, userId: actors.manager.userId, roleId: managerRole, branchId: A },
      { tenantId: tenant, userId: actors.register.userId, roleId: registerRole, branchId: A },
      { tenantId: tenant, userId: actors.register.userId, roleId: registerRole, branchId: B },
      { tenantId: tenant, userId: actors.registerB.userId, roleId: registerRole, branchId: B },
      { tenantId: tenant, userId: actors.managerB.userId, roleId: managerRole, branchId: B },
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

const pending = async (day: number, reason?: string, key: Key = 'register') => {
  const date = futureDate(day);
  const response = await call(key, 'POST', path(), allDay(date, date, { reason }));
  expect(response.status, response.text).toBe(201);
  return json(response.text) as { id: string; startsAt: string; endsAt: string };
};

const decisionRows = (id: string) =>
  withTenant(tenant, async (tx) => ({
    request: (await tx.execute(sql`SELECT * FROM time_off_requests WHERE id = ${id}::uuid`))
      .rows[0],
    history: (
      await tx.execute(sql`SELECT * FROM time_off_request_history WHERE request_id = ${id}::uuid`)
    ).rows,
    audit: (
      await tx.execute(sql`SELECT after FROM audit_logs
        WHERE object_id = ${id}::uuid AND action = 'time_off.decided'`)
    ).rows,
    outbox: (
      await tx.execute(sql`SELECT id, payload FROM outbox_events WHERE event_type = 'time_off.decided'
        AND payload->>'requestId' = ${id}`)
    ).rows,
  }));

describe('time-off decisions HTTP', () => {
  it('requires manage on all three routes and conceals wrong scope, tenant and path', async () => {
    const { id } = await pending(70);
    const url = `${path()}/${id}`;
    for (const [method, suffix, body] of [
      ['GET', '', undefined],
      ['POST', '/approve', { version: 1 }],
      ['POST', '/reject', { version: 1, reason: 'Valid reason' }],
    ] as const) {
      expect(codeOf(await call('register', method, `${url}${suffix}`, body))).toBe(
        '403 PERMISSION_DENIED',
      );
      for (const key of ['managerB', 'foreign'] as const)
        expect(codeOf(await call(key, method, `${url}${suffix}`, body))).toBe('404 NOT_FOUND');
      for (const otherUrl of [
        `${path()}/bad-id`,
        `${path()}/${uuid()}`,
        `${path('bad-branch')}/${id}`,
        `${path(B)}/${id}`,
      ])
        expect(codeOf(await call('owner', method, `${otherUrl}${suffix}`, body))).toBe(
          '404 NOT_FOUND',
        );
    }
    expect((await decisionRows(id)).request).toMatchObject({ status: 'pending', version: 1 });
  });

  it('checks fresh permissions even after an authorized detail call', async () => {
    const { id } = await pending(71);
    const role = uuid();
    await withTenant(tenant, async (tx) => {
      await tx.insert(roles).values({ id: role, tenantId: tenant, name: `Revocable ${role}` });
      await tx.insert(rolePermissions).values({
        tenantId: tenant,
        roleId: role,
        permissionKey: 'shift.manage',
        scope: 'branch',
      });
      await tx.insert(userBranchRoles).values({
        tenantId: tenant,
        userId: actors.none.userId,
        roleId: role,
        branchId: A,
      });
    });
    const url = `${path()}/${id}`;
    expect((await call('none', 'GET', url)).status).toBe(200);
    await withTenant(tenant, (tx) =>
      tx.execute(sql`DELETE FROM user_branch_roles WHERE role_id = ${role}::uuid`),
    );
    expect(codeOf(await call('none', 'POST', `${url}/approve`, { version: 1 }))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect((await decisionRows(id)).request).toMatchObject({ status: 'pending', version: 1 });
  });

  it('rejects self-decisions even with branch management permission', async () => {
    const { id } = await pending(72, undefined, 'owner');
    for (const [action, body] of [
      ['approve', { version: 1 }],
      ['reject', { version: 1, reason: 'Valid reason' }],
    ] as const)
      expect(codeOf(await call('owner', 'POST', `${path()}/${id}/${action}`, body))).toBe(
        '403 PERMISSION_DENIED',
      );
    expect((await decisionRows(id)).request).toMatchObject({ status: 'pending', version: 1 });
  });

  it('validates rejection and keeps both reasons out of history, audit and outbox', async () => {
    const reason = `request ${uuid()}`;
    const decisionReason = `decision ${uuid()}`;
    const { id } = await pending(73, reason);
    const url = `${path()}/${id}`;
    for (const body of [{ version: 1 }, { version: 1, reason: 'x'.repeat(201) }])
      expect(codeOf(await call('manager', 'POST', `${url}/reject`, body))).toBe('400 BAD_REQUEST');
    expect((await decisionRows(id)).request).toMatchObject({ status: 'pending', version: 1 });
    const response = await call('manager', 'POST', `${url}/reject`, {
      version: 1,
      reason: ` ${decisionReason} `,
    });
    expect(response.status, response.text).toBe(200);
    expect(json(response.text)).toMatchObject({
      request: { reason, decisionReason, status: 'rejected', version: 2 },
      affectedAppointmentIds: [],
      affectedCount: 0,
    });
    const { request, ...effects } = await decisionRows(id);
    expect(request).toMatchObject({ decision_reason: decisionReason, status: 'rejected' });
    expect(effects.history).toContainEqual(expect.objectContaining({ to_status: 'rejected' }));
    const ids = { branchId: A, userId: actors.register.userId };
    expect(effects.audit).toEqual([{ after: { ...ids, status: 'rejected', affectedCount: 0 } }]);
    expect(effects.outbox).toEqual([
      {
        id: uuidv5(`${id}/decided`, uuidv5.URL),
        payload: { ...ids, requestId: id, status: 'rejected' },
      },
    ]);
    expect(JSON.stringify(effects)).not.toContain(reason);
    expect(JSON.stringify(effects)).not.toContain(decisionReason);
    const detail = await call('manager', 'GET', url);
    expect(detail.status, detail.text).toBe(200);
    expect(json(detail.text)).toEqual(json(response.text));
  });

  it('previews and warns about affected appointments without mutating booking or messaging data', async () => {
    const { id, startsAt, endsAt } = await pending(74);
    const service = uuid();
    const customer = uuid();
    const url = `${path()}/${id}`;
    const fixtures = [
      {
        id: uuid(),
        status: 'confirmed',
        start: startsAt,
        branch: A,
        performer: actors.register.userId,
      },
      {
        id: uuid(),
        status: 'pending',
        start: new Date(Date.parse(startsAt) + 3_600_000).toISOString(),
        branch: A,
        performer: actors.register.userId,
      },
      {
        id: uuid(),
        status: 'completed',
        start: startsAt,
        branch: A,
        performer: actors.register.userId,
      },
      {
        id: uuid(),
        status: 'confirmed',
        start: endsAt,
        branch: A,
        performer: actors.register.userId,
      },
      {
        id: uuid(),
        status: 'confirmed',
        start: startsAt,
        branch: B,
        performer: actors.register.userId,
      },
      {
        id: uuid(),
        status: 'confirmed',
        start: startsAt,
        branch: A,
        performer: actors.manager.userId,
      },
    ];
    await withTenant(tenant, async (tx) => {
      await tx.execute(sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, use_shifts)
        VALUES (${tenant}::uuid, ${A}::uuid, false)`);
      await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
        VALUES (${service}::uuid, ${tenant}::uuid, 'Treatment', 30)`);
      await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
        VALUES (${tenant}::uuid, ${A}::uuid, ${service}::uuid), (${tenant}::uuid, ${B}::uuid, ${service}::uuid)`);
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
        VALUES (${customer}::uuid, ${tenant}::uuid, ${A}::uuid, 'manual')`);
      for (const a of fixtures)
        await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id,
          service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
          VALUES (${a.id}::uuid, ${tenant}::uuid, ${customer}::uuid, ${a.branch}::uuid,
            ${service}::uuid, ${a.performer}::uuid, ${a.start}::timestamptz,
            ${a.start}::timestamptz + interval '30 minutes', ${a.start}::timestamptz + interval '35 minutes',
            ${a.status}, 'staff', ${actors.owner.userId}::uuid)`);
    });
    const snapshot = () =>
      withTenant(tenant, async (tx) => ({
        appointments: (
          await tx.execute(sql`SELECT id, status, version, updated_at, performer_user_id,
            starts_at, blocked_until FROM appointments ORDER BY id`)
        ).rows,
        counts: (
          await tx.execute(sql`SELECT (SELECT count(*) FROM appointment_status_history) AS history,
            (SELECT count(*) FROM messages) AS messages,
            (SELECT count(*) FROM outbox_events WHERE event_type LIKE 'appointment.%') AS events`)
        ).rows,
      }));
    const before = await snapshot();
    const disabled = await call('manager', 'GET', url);
    expect(disabled.status, disabled.text).toBe(200);
    expect(json(disabled.text)).toMatchObject({ affectedCount: 0, affectedAppointmentIds: [] });
    await withTenant(tenant, (tx) =>
      tx.execute(
        sql`UPDATE branch_booking_settings SET use_shifts = true WHERE branch_id = ${A}::uuid`,
      ),
    );
    const preview = await call('manager', 'GET', url);
    const affected = {
      affectedCount: 2,
      affectedAppointmentIds: fixtures
        .slice(0, 2)
        .map((a) => a.id)
        .sort(),
    };
    expect(preview.status, preview.text).toBe(200);
    expect(preview.headers['cache-control']).toBe('no-store');
    expect(json(preview.text)).toMatchObject({ request: { status: 'pending' }, ...affected });
    expect((await decisionRows(id)).request).toMatchObject({ status: 'pending', version: 1 });

    const approve = `${url}/approve`;
    const response = await call('manager', 'POST', approve, { version: 1 });
    expect(response.status, response.text).toBe(200);
    expect(json(response.text)).toMatchObject({
      request: {
        status: 'approved',
        decidedBy: actors.manager.userId,
        decisionReason: null,
        version: 2,
      },
      ...affected,
    });
    const detail = await call('manager', 'GET', url);
    expect(detail.status, detail.text).toBe(200);
    expect(json(detail.text)).toEqual(json(response.text));
    expect(codeOf(await call('manager', 'POST', approve, { version: 2 }))).toBe(
      '409 INVALID_TRANSITION',
    );
    expect(codeOf(await call('manager', 'POST', approve, { version: 1 }))).toBe(
      '409 VERSION_CONFLICT',
    );
    const saved = await decisionRows(id);
    expect(saved.request).toMatchObject({ decided_by: actors.manager.userId, version: 2 });
    expect(saved.history.filter((row) => row.from_status === 'pending')).toEqual([
      expect.objectContaining({ to_status: 'approved', actor_user_id: actors.manager.userId }),
    ]);
    const ids = { branchId: A, userId: actors.register.userId };
    expect(saved.audit).toEqual([{ after: { ...ids, status: 'approved', affectedCount: 2 } }]);
    expect(saved.outbox).toEqual([
      {
        id: uuidv5(`${id}/decided`, uuidv5.URL),
        payload: { ...ids, requestId: id, status: 'approved' },
      },
    ]);
    expect(await snapshot()).toEqual(before);
  });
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
