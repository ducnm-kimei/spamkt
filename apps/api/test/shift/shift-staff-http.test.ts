// S16-06b: branch roles admit staff to scheduling; booking still admits only performers.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { computeAvailableSlots, utcMsToLocal } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { loadAvailabilityInput } from '../../src/modules/booking/availability.repository.js';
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

const KEYS = [
  'owner',
  'manager',
  'saleA',
  'saleB',
  'disabled',
  'invited',
  'revoked',
  'requester',
  'managerB',
  'foreign',
] as const;
type Key = (typeof KEYS)[number];
type Roster = { userId: string; displayName: string; isDoctor: boolean; isPerformer: boolean };
let server: Server;
let tenant: string;
let foreignTenant: string;
let A: string;
let B: string;
let role: string;
let full: string;
let otherTemplate: string;
let morning: string;
let service: string;
let actors: Record<Key, SignedIn>;
const addDays = (date: string, days: number) =>
  new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
const D = addDays(utcMsToLocal(Date.now()).date, 3);
const call = (key: Key, method: string, path: string, body?: unknown) =>
  send(
    server.port,
    method,
    `${key === 'foreign' ? 'foreign' : 'staff'}.spa.localhost:${server.port}`,
    path,
    {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
const put = (
  key: Key,
  userId: string,
  date = D,
  version = 0,
  templateId: string | null = full,
  branch = A,
) =>
  call(key, 'PUT', `/branches/${branch}/shifts/${userId}/${date}`, {
    version,
    templateIds: templateId === null ? [] : [templateId],
  });
const rosterPath = (branch = A) => `/branches/${branch}/shifts?from=${D}&to=${D}`;
const allDay = (date: string, userId?: string) => ({
  allDay: true,
  fromDate: date,
  toDate: date,
  ...(userId === undefined ? {} : { userId }),
});
const swapBody = (date = addDays(D, 12)) => ({
  sourceWorkDate: date,
  targetWorkDate: addDays(date, 1),
  targetTemplateId: full,
});
const dayRows = (userId: string, date: string, branch = A) =>
  withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute<{ version: number; templateId: string | null }>(sql`
        SELECT version, template_id::text AS "templateId" FROM shifts
        WHERE branch_id = ${branch}::uuid AND user_id = ${userId}::uuid
          AND work_date = ${date}::date ORDER BY starts_at`)
      ).rows,
  );

beforeAll(async () => {
  [tenant, foreignTenant] = [await createTestTenant(), await createTestTenant()];
  const entries: [Key, SignedIn][] = [];
  for (const key of KEYS)
    entries.push([key, await signedIn(key === 'foreign' ? foreignTenant : tenant, `Staff ${key}`)]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B, role, full, otherTemplate, morning, service] = [
    uuid(),
    uuid(),
    uuid(),
    uuid(),
    uuid(),
    uuid(),
    uuid(),
  ];
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: tenant, name: 'A' },
      { id: B, tenantId: tenant, name: 'B' },
    ]);
    const ids = await seedSystemRoles(tx, tenant);
    await tx.insert(roles).values({ id: role, tenantId: tenant, name: `Revocable ${role}` });
    await tx.insert(rolePermissions).values({
      tenantId: tenant,
      roleId: role,
      permissionKey: 'shift.view',
      scope: 'branch',
    });
    for (const [key, roleId, branchId] of [
      ['owner', ids.owner, null],
      ['manager', ids.manager, A],
      ['saleA', ids.sale, A],
      ['saleB', ids.sale, B],
      ['disabled', ids.sale, A],
      ['invited', ids.sale, A],
      ['revoked', role, A],
      ['requester', ids.technician, A],
      ['managerB', ids.manager, B],
    ] as const)
      await tx.insert(userBranchRoles).values({
        tenantId: tenant,
        userId: actors[key].userId,
        roleId,
        branchId,
      });
    await tx.execute(sql`UPDATE users SET status = 'disabled', disabled_at = now()
      WHERE id = ${actors.disabled.userId}::uuid`);
    await tx.execute(sql`UPDATE users SET status = 'invited'
      WHERE id = ${actors.invited.userId}::uuid`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${tenant}::uuid, ${A}::uuid, ${actors.manager.userId}::uuid)`);
    await tx.execute(sql`INSERT INTO shift_templates (id, tenant_id, branch_id, name) VALUES
      (${full}::uuid, ${tenant}::uuid, ${A}::uuid, 'Full day'),
      (${otherTemplate}::uuid, ${tenant}::uuid, ${B}::uuid, 'Full day'),
      (${morning}::uuid, ${tenant}::uuid, ${A}::uuid, 'Morning')`);
    for (const [templateId, branchId, endsLocal] of [
      [full, A, '20:00'],
      [otherTemplate, B, '20:00'],
      [morning, A, '09:00'],
    ] as const)
      await tx.execute(sql`INSERT INTO shift_template_segments
        (id, tenant_id, branch_id, template_id, position, starts_local, ends_local)
        VALUES (${uuid()}::uuid, ${tenant}::uuid, ${branchId}::uuid, ${templateId}::uuid,
          1, '08:00', ${endsLocal}::time)`);
    await tx.execute(sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, use_shifts)
      VALUES (${tenant}::uuid, ${A}::uuid, true)`);
    await tx.execute(sql`INSERT INTO branch_opening_hours
      (tenant_id, branch_id, weekday, opens_at, closes_at)
      SELECT ${tenant}::uuid, ${A}::uuid, n, '08:00'::time, '20:00'::time
      FROM generate_series(1, 7) n`);
    await tx.execute(sql`INSERT INTO staff_weekly_schedules
      (id, tenant_id, branch_id, user_id, weekday, template_id)
      SELECT gen_random_uuid(), ${tenant}::uuid, ${A}::uuid, ${actors.manager.userId}::uuid,
        n, ${full}::uuid FROM generate_series(1, 7) n`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, resource_kind)
      VALUES (${service}::uuid, ${tenant}::uuid, 'Treatment', 30, 'bed')`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${tenant}::uuid, ${A}::uuid, ${service}::uuid)`);
    await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
      VALUES (${tenant}::uuid, ${A}::uuid, ${actors.manager.userId}::uuid, ${service}::uuid)`);
    await tx.execute(sql`INSERT INTO resources (id, tenant_id, branch_id, name, kind, capacity)
      VALUES (${uuid()}::uuid, ${tenant}::uuid, ${A}::uuid, 'Bed', 'bed', 1)`);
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
}, 90_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('branch staff scheduling HTTP', () => {
  it('manager assigns and audits a shift for a non-performer', async () => {
    const response = await put('manager', actors.saleA.userId);
    expect(response.status, response.text).toBe(200);
    expect(json(response.text)).toEqual({ version: 1, affectedAppointmentIds: [] });
    expect(await dayRows(actors.saleA.userId, D)).toEqual([{ version: 1, templateId: full }]);
    const audit = await withTenant(tenant, (tx) =>
      tx.execute(sql`SELECT after FROM audit_logs WHERE action = 'shift.changed'
        AND object_id = ${A}::uuid AND after->>'userId' = ${actors.saleA.userId}`),
    );
    expect(audit.rows).toContainEqual({
      after: expect.objectContaining({ userId: actors.saleA.userId, createdCount: 1 }),
    });
    const cleared = await put('manager', actors.saleA.userId, D, 1, null);
    expect(cleared.status, cleared.text).toBe(200);
  });

  it('rejects staff with only another branch role and accepts a chain-wide owner', async () => {
    expect(codeOf(await put('manager', actors.saleB.userId))).toBe('422 PERFORMER_NOT_ELIGIBLE');
    expect(await dayRows(actors.saleB.userId, D)).toEqual([]);
    const leave = await call(
      'manager',
      'POST',
      `/branches/${A}/time-off`,
      allDay(D, actors.saleB.userId),
    );
    expect(codeOf(leave)).toBe('422 PERFORMER_NOT_ELIGIBLE');
    const response = await put('owner', actors.owner.userId, D, 0, otherTemplate, B);
    expect(response.status, response.text).toBe(200);
    expect(await dayRows(actors.owner.userId, D, B)).toEqual([
      { version: 1, templateId: otherTemplate },
    ]);
  });

  it.each(['disabled', 'invited'] as const)(
    'rejects %s staff for shifts, leave and swaps',
    async (key) => {
      expect(codeOf(await put('manager', actors[key].userId))).toBe('422 PERFORMER_NOT_ELIGIBLE');
      const leave = await call(
        'manager',
        'POST',
        `/branches/${A}/time-off`,
        allDay(D, actors[key].userId),
      );
      expect(codeOf(leave)).toBe('422 PERFORMER_NOT_ELIGIBLE');
      expect(codeOf(await call(key, 'POST', `/branches/${A}/shift-swaps`, swapBody()))).toBe(
        '401 AUTH_UNAUTHENTICATED',
      );
      expect(await dayRows(actors[key].userId, D)).toEqual([]);
    },
  );

  it('sale sees every branch staff member with exactly the public roster fields', async () => {
    const response = await call('saleA', 'GET', rosterPath());
    expect(response.status, response.text).toBe(200);
    const roster = json(response.text).performers as Roster[];
    expect(roster).toContainEqual({
      userId: actors.saleA.userId,
      displayName: 'Staff saleA',
      isDoctor: false,
      isPerformer: false,
    });
    expect(roster).toContainEqual({
      userId: actors.manager.userId,
      displayName: 'Staff manager',
      isDoctor: false,
      isPerformer: true,
    });
    for (const person of roster)
      expect(Object.keys(person).sort()).toEqual([
        'displayName',
        'isDoctor',
        'isPerformer',
        'userId',
      ]);
    for (const key of ['saleB', 'disabled', 'invited', 'managerB', 'foreign'] as const)
      expect(roster.map((person) => person.userId)).not.toContain(actors[key].userId);
    expect(response.text).not.toMatch(/@|email|phone|\+84|\b0\d{9}\b/i);
  });

  it('checks functional permission, branch scope, tenant and just-revoked grants', async () => {
    expect(codeOf(await put('saleA', actors.saleA.userId))).toBe('403 PERMISSION_DENIED');
    expect((await call('manager', 'GET', rosterPath())).status).toBe(200);
    expect(codeOf(await call('manager', 'GET', rosterPath(B)))).toBe('404 NOT_FOUND');
    expect(codeOf(await put('manager', actors.saleA.userId, D, 0, otherTemplate, B))).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf(await call('foreign', 'GET', rosterPath()))).toBe('404 NOT_FOUND');
    expect((await call('revoked', 'GET', rosterPath())).status).toBe(200);
    const roleResponse = await call('owner', 'GET', `/roles/${role}`);
    expect(roleResponse.status, roleResponse.text).toBe(200);
    const revoke = await call('owner', 'PATCH', `/roles/${role}`, {
      version: json(roleResponse.text).version,
      grants: [],
    });
    expect(revoke.status, revoke.text).toBe(200);
    expect(codeOf(await call('revoked', 'GET', rosterPath()))).toBe('403 PERMISSION_DENIED');
  });

  it('conceals cross-branch and cross-tenant reads without contact data', async () => {
    for (const key of ['saleA', 'foreign'] as const) {
      const response = await call(key, 'GET', rosterPath(B));
      expect(codeOf(response)).toBe('404 NOT_FOUND');
      expect(response.text).not.toMatch(/@|email|phone|\+84|\b0\d{9}\b/i);
    }
  });

  it.each(['managerB', 'foreign'] as const)(
    'conceals shift, leave and swap writes from %s outside A',
    async (key) => {
      expect(codeOf(await put(key, actors.saleA.userId))).toBe('404 NOT_FOUND');
      const leave = await call(
        key,
        'POST',
        `/branches/${A}/time-off`,
        allDay(D, actors.saleA.userId),
      );
      expect(codeOf(leave)).toBe('404 NOT_FOUND');
      expect(codeOf(await call(key, 'POST', `/branches/${A}/shift-swaps`, swapBody()))).toBe(
        '404 NOT_FOUND',
      );
    },
  );

  it('serializes concurrent writes for a non-performer', async () => {
    const date = addDays(D, 1);
    const responses = await Promise.all([
      put('manager', actors.saleA.userId, date),
      put('manager', actors.saleA.userId, date),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(codeOf(responses.find((response) => response.status === 409)!)).toBe(
      '409 VERSION_CONFLICT',
    );
    expect(await dayRows(actors.saleA.userId, date)).toEqual([{ version: 1, templateId: full }]);
  });

  it('manager records approved leave for a non-performer while sale cannot self-register', async () => {
    const response = await call(
      'manager',
      'POST',
      `/branches/${A}/time-off`,
      allDay(addDays(D, 2), actors.saleA.userId),
    );
    expect(response.status, response.text).toBe(201);
    expect(json(response.text)).toMatchObject({ status: 'approved', userId: actors.saleA.userId });
    const denied = await call('saleA', 'POST', `/branches/${A}/time-off`, allDay(addDays(D, 3)));
    expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
  });

  it('registers, approves and cancels leave without performer membership', async () => {
    const base = `/branches/${A}/time-off`;
    const response = await call('requester', 'POST', base, allDay(addDays(D, 10)));
    expect(response.status, response.text).toBe(201);
    expect(json(response.text)).toMatchObject({
      status: 'pending',
      userId: actors.requester.userId,
    });
    const approved = await call('manager', 'POST', `${base}/${json(response.text).id}/approve`, {
      version: 1,
    });
    expect(approved.status, approved.text).toBe(200);
    expect(json(approved.text)).toMatchObject({ request: { status: 'approved', version: 2 } });
    const next = await call('requester', 'POST', base, allDay(addDays(D, 11)));
    expect(next.status, next.text).toBe(201);
    const cancelled = await call('requester', 'POST', `${base}/${json(next.text).id}/cancel`, {
      version: 1,
    });
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(json(cancelled.text)).toMatchObject({ status: 'cancelled', version: 2 });
  });

  it('requests and approves a swap for staff without performer membership', async () => {
    const source = addDays(D, 12);
    const assigned = await put('manager', actors.requester.userId, source);
    expect(assigned.status, assigned.text).toBe(200);
    const base = `/branches/${A}/shift-swaps`;
    const response = await call('requester', 'POST', base, swapBody(source));
    expect(response.status, response.text).toBe(201);
    expect(json(response.text)).toMatchObject({
      status: 'pending',
      userId: actors.requester.userId,
    });
    const approved = await call('manager', 'POST', `${base}/${json(response.text).id}/approve`, {
      version: 1,
    });
    expect(approved.status, approved.text).toBe(200);
    expect(json(approved.text)).toMatchObject({ request: { status: 'approved', version: 2 } });
    expect(await dayRows(actors.requester.userId, source)).toEqual([]);
    expect(await dayRows(actors.requester.userId, addDays(source, 1))).toEqual([
      { version: 1, templateId: full },
    ]);
  });

  it('non-performer shifts and approved leave never change booking availability', async () => {
    const load = () =>
      withTenant(tenant, (tx) =>
        loadAvailabilityInput(tx, { branchId: A, serviceId: service, date: D }),
      );
    const before = computeAvailableSlots(await load());
    expect(before.length).toBeGreaterThan(0);
    const shift = await put('manager', actors.saleA.userId, D, 0, morning);
    expect(shift.status, shift.text).toBe(200);
    const leave = await call(
      'manager',
      'POST',
      `/branches/${A}/time-off`,
      allDay(D, actors.saleA.userId),
    );
    expect(leave.status, leave.text).toBe(201);
    expect(json(leave.text).status).toBe('approved');
    const input = await load();
    expect(input.useShifts).toBe(true);
    expect(input.performers.map((person) => person.userId)).toEqual([actors.manager.userId]);
    expect(input.shifts).toBeDefined();
    expect(input.timeOff).toBeDefined();
    expect(input.shifts!.map((shift) => shift.userId)).not.toContain(actors.saleA.userId);
    expect(input.timeOff!.map((leave) => leave.userId)).not.toContain(actors.saleA.userId);
    expect(computeAvailableSlots(input)).toEqual(before);
    const cleared = await put('manager', actors.saleA.userId, D, 1, null);
    expect(cleared.status, cleared.text).toBe(200);
  });

  it('copies every eligible staff member when userId is omitted', async () => {
    const source = addDays(D, 35 - (utcMsToLocal(Date.parse(`${D}T12:00:00Z`)).isoWeekday - 1));
    const assigned = await put('manager', actors.saleA.userId, source);
    expect(assigned.status, assigned.text).toBe(200);
    const response = await call('manager', 'POST', `/branches/${A}/shifts/copy-week`, {
      sourceWeekStart: source,
      repeatWeeks: 1,
    });
    expect(response.status, response.text).toBe(200);
    expect(json(response.text)).toMatchObject({ created: 1, skipped: [] });
    expect(await dayRows(actors.saleA.userId, addDays(source, 7))).toEqual([
      { version: 1, templateId: full },
    ]);
    const membership = await withTenant(tenant, (tx) =>
      tx.execute(sql`SELECT user_id FROM branch_performers
        WHERE user_id = ANY(${sql.param([actors.saleA.userId, actors.requester.userId])}::uuid[])`),
    );
    expect(membership.rows).toEqual([]);
  });
});
