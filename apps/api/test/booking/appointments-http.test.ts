import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  maskPhone,
  maskPhonesInText,
  pastDueCutoffMs,
  type Permission,
  WALK_IN_REFUSALS,
} from '@spamkt/shared';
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
  | 'owner'
  | 'manager'
  | 'sale'
  | 'staff'
  | 'noView'
  | 'viewOnly'
  | 'phoneBranch'
  | 'approverNoView'
  | 'tenantB';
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
const anonymousCall = (path: string) => send(server.port, 'GET', `${host.a}:${server.port}`, path);
const uuid = () => uuidv7();
let appointmentA: string;
let appointmentB: string;
let appointmentTenantB: string;
let customerA: string;
let customerB: string;
let serviceA: string;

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
    'viewOnly',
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
    ['appointment.create', 'assigned'],
    ['appointment.view', 'assigned'],
    ['customer.view', 'assigned'],
  ]);
  await grant(ta, actors.staff.userId, branchA, [
    ['appointment.view', 'own'],
    ['appointment.approve', 'branch'],
  ]);
  await grant(ta, actors.noView.userId, null, [['appointment.create', 'all']]);
  await grant(ta, actors.viewOnly.userId, branchA, [['appointment.view', 'branch']]);
  await grant(ta, actors.phoneBranch.userId, branchA, [
    ['appointment.view', 'all'],
    ['customer.view', 'assigned'],
    ['customer.phone.full', 'branch'],
  ]);
  await grant(ta, actors.approverNoView.userId, branchA, [['appointment.approve', 'branch']]);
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
    appointmentTenantB = foreignAppointment;
  });
  await withTenant(ta, async (tx) => {
    serviceA = uuid();
    await tx.execute(
      sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes) VALUES (${serviceA}, ${ta}, 'Treatment', 30, 0)`,
    );
    await tx.insert(branchServices).values([
      { tenantId: ta, branchId: branchA, serviceId: serviceA },
      { tenantId: ta, branchId: branchB, serviceId: serviceA },
    ]);
    await tx.insert(branchPerformers).values([
      { tenantId: ta, branchId: branchA, userId: actors.staff.userId },
      { tenantId: ta, branchId: branchB, userId: actors.owner.userId },
    ]);
    await tx.execute(
      sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id) VALUES (${ta}, ${branchA}, ${actors.staff.userId}, ${serviceA})`,
    );
    await tx.execute(
      sql`INSERT INTO branch_booking_settings (tenant_id, branch_id) VALUES (${ta}, ${branchA})`,
    );
    await tx.execute(
      sql`INSERT INTO branch_opening_hours (tenant_id, branch_id, weekday, opens_at, closes_at) SELECT ${ta}, ${branchA}, day, '08:00', '18:00' FROM generate_series(1, 7) day`,
    );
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
      else appointmentB = id;
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by, contact_name, contact_phone_e164, customer_note, internal_note)
        VALUES (${id}, ${ta}, ${appointmentCustomer}, ${branchId}, ${serviceA}, ${performer}, now()+interval '1 day', now()+interval '1 day 30 minutes', now()+interval '1 day 30 minutes', ${status}, 'staff', ${actors.owner.userId}, 'Lan 0912345678', '+84912345678', 'Ghi chu 0912345678', 'Noi bo 0912345678')`);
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

describe('appointments HTTP', () => {
  it('guards list, pending-count and detail with four permission/scope cases', async () => {
    const start = new Date(Date.now() + 12 * 3600_000).toISOString();
    const end = new Date(Date.now() + 3 * 86400_000).toISOString();
    const query = `?from=${encodeURIComponent(start)}&to=${encodeURIComponent(end)}`;
    const list = await call('owner', `/appointments${query}`);
    expect(list.status, list.text).toBe(200);
    expect(json(list.text).items as unknown[]).toHaveLength(2);
    const defaultWindow = await call('owner', '/appointments');
    expect(defaultWindow.status, defaultWindow.text).toBe(200);
    expect(json(defaultWindow.text).items as unknown[]).toHaveLength(2);
    expect(codeOf(await anonymousCall(`/appointments${query}`))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await call('noView', `/appointments${query}`))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call('noView', '/appointments?from=not-a-date&to=also-invalid'))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(
      json((await call('manager', `/appointments${query}`)).text).items as unknown[],
    ).toHaveLength(1);
    expect(
      json((await call('sale', `/appointments${query}`)).text).items as unknown[],
    ).toHaveLength(1);
    const staffList = await call('staff', `/appointments${query}`);
    expect(staffList.status, staffList.text).toBe(200);
    const staffItems = json(staffList.text).items as Record<string, unknown>[];
    expect(staffItems).toHaveLength(1);
    expect(staffItems[0]!.customer).toEqual({ id: null, name: 'Khách' });
    expect(JSON.stringify(staffItems[0])).not.toContain('customerId');
    expect(codeOf(await anonymousCall(`/appointments/${appointmentA}`))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
    expect((await call('manager', `/appointments/${appointmentA}`)).status).toBe(200);
    const managerDetail = json((await call('manager', `/appointments/${appointmentA}`)).text);
    expect(managerDetail.allowedActions).toEqual(['confirm', 'propose', 'reject', 'edit']);
    expect(managerDetail).toMatchObject({
      branchId: expect.any(String),
      serviceId: expect.any(String),
      performerUserId: actors.staff.userId,
      resourceId: null,
      version: expect.any(Number),
      blockedUntil: expect.any(String),
    });
    expect(
      json((await call('owner', `/appointments/${appointmentA}`)).text).allowedActions,
    ).toEqual(['confirm', 'propose', 'reject', 'edit']);
    expect(codeOf(await call('manager', `/appointments/${appointmentB}`))).toBe('404 NOT_FOUND');
    expect((await call('sale', `/appointments/${appointmentA}`)).status).toBe(200);
    expect(codeOf(await call('sale', `/appointments/${appointmentB}`))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('noView', `/appointments/${appointmentA}`))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(codeOf(await call('tenantB', `/appointments/${appointmentA}`))).toBe('404 NOT_FOUND');
    const tenantAList = json((await call('owner', '/appointments')).text).items as { id: string }[];
    expect(tenantAList.map(({ id }) => id)).not.toContain(appointmentTenantB);
    expect(tenantAList).toHaveLength(2);
    expect(json((await call('tenantB', '/appointments')).text).items as unknown[]).toHaveLength(1);
    expect(
      codeOf(
        await call('owner', '/appointments?from=2030-01-01T00:00:00Z&to=2030-01-09T00:00:00Z'),
      ).startsWith('422'),
    ).toBe(true);
    expect(
      codeOf(
        await call('owner', '/appointments?from=2030-01-02T00:00:00Z&to=2030-01-01T00:00:00Z'),
      ),
    ).toBe('422 BAD_REQUEST');
    expect(codeOf(await call('noView', '/appointments/not-a-uuid'))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call('owner', '/appointments/not-a-uuid'))).toBe('404 NOT_FOUND');
  });
  it('returns only current-start reminder results in appointment detail', async () => {
    const before = json((await call('owner', `/appointments/${appointmentA}`)).text);
    expect(before.reminders).toEqual([]);
    const reminder = await withTenant(ta, async (tx) => {
      const startsAt = (
        await tx.execute<{ startsAt: Date | string }>(
          sql`SELECT starts_at AS "startsAt" FROM appointments WHERE id=${appointmentA}`,
        )
      ).rows[0]!.startsAt;
      const dueAt = new Date(startsAt).toISOString();
      const id = uuid();
      await tx.execute(sql`INSERT INTO appointment_reminders
        (id,tenant_id,branch_id,appointment_id,kind,starts_at,due_at)
        SELECT ${id}::uuid,tenant_id,branch_id,id,'reminder_24h',${dueAt}::timestamptz,${dueAt}::timestamptz
        FROM appointments WHERE id=${appointmentA}
        UNION ALL
        SELECT ${uuid()}::uuid,tenant_id,branch_id,id,'reminder_2h',starts_at-interval '1 hour',
          ${new Date(new Date(startsAt).getTime() - 3_600_000).toISOString()}::timestamptz
        FROM appointments WHERE id=${appointmentA}`);
      return { dueAt };
    });
    const response = await call('owner', `/appointments/${appointmentA}`);
    expect(response.status, response.text).toBe(200);
    const detail = json(response.text);
    const reminders = detail.reminders as Record<string, unknown>[];
    expect(reminders).toEqual([
      {
        kind: 'reminder_24h',
        status: 'scheduled',
        reasonCode: null,
        dueAt: reminder.dueAt,
        sentAt: null,
      },
    ]);
    expect(Object.keys(reminders[0]!).sort()).toEqual(
      ['kind', 'status', 'reasonCode', 'dueAt', 'sentAt'].sort(),
    );
  });
  it('does not advertise transition actions for appointments in an archived branch', async () => {
    await withTenant(ta, (tx) =>
      tx.execute(
        sql`UPDATE branches SET status='archived', archived_at=clock_timestamp() WHERE id=${branchA}`,
      ),
    );
    try {
      const detail = await call('owner', `/appointments/${appointmentA}`);
      expect(detail.status, detail.text).toBe(200);
      expect(json(detail.text).allowedActions).toEqual([]);
    } finally {
      await withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE branches SET status='active', archived_at=NULL WHERE id=${branchA}`),
      );
    }
  });
  it('authorizes branch-scoped availability and reports free performers without exposing contacts', async () => {
    const date = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);
    const query = (branchId: string, serviceId = serviceA, day = date) =>
      `/appointments/availability?branchId=${branchId}&serviceId=${serviceId}&date=${day}`;
    const available = await call('manager', query(branchA));
    expect(available.status, available.text).toBe(200);
    expect(available.headers['cache-control']).toContain('no-store');
    const slots = json(available.text).slots as {
      startsAt: string;
      endsAt: string;
      free: boolean;
      performers: { userId: string; name: string; free: boolean }[];
    }[];
    expect(slots.length).toBeGreaterThan(0);
    expect(slots[0]).toMatchObject({
      startsAt: expect.any(String),
      endsAt: expect.any(String),
      free: true,
      performers: [{ userId: actors.staff.userId, name: expect.any(String), free: true }],
    });
    expect(JSON.stringify(slots)).not.toContain('+84912345678');
    expect(codeOf(await call('manager', query(branchB))).startsWith('404')).toBe(true);
    expect(codeOf(await call('tenantB', query(branchA))).startsWith('404')).toBe(true);
    expect(codeOf(await call('viewOnly', query(branchA))).startsWith('403')).toBe(true);
    expect(
      codeOf(
        await call('sale', `${query(branchA)}&excludeAppointmentId=${appointmentB}`),
      ).startsWith('404'),
    ).toBe(true);
    expect(
      (await call('sale', `${query(branchA)}&excludeAppointmentId=${appointmentA}`)).status,
    ).toBe(200);
    expect(
      codeOf(await call('owner', query(branchA, serviceA, '2026-02-30'))).startsWith('422'),
    ).toBe(true);
  });
  it('adds the state at the current minute only with includeNow=true and today (S30-03a)', async () => {
    const day = (offset: number) =>
      new Date(Date.now() + 7 * 3600_000 + offset * 86400_000).toISOString().slice(0, 10);
    const query = (branchId: string, date = day(0)) =>
      `/appointments/availability?branchId=${branchId}&serviceId=${serviceA}&date=${date}`;
    const reply = await call('manager', `${query(branchA)}&includeNow=true`);
    expect(reply.status, reply.text).toBe(200);
    // `refusal` and `free` depend on the hour the test runs; the shared test covers their values.
    const now = json(reply.text).now as { refusal: string | null };
    const { refusal } = now;
    expect([null, ...WALK_IN_REFUSALS]).toContain(refusal);
    expect(now).toEqual({
      startsAt: expect.stringMatching(/:00\.000Z$/),
      refusal,
      performers: [
        {
          userId: actors.staff.userId,
          name: expect.any(String),
          free: expect.any(Boolean),
          overlappable: expect.any(Boolean),
        },
      ],
      freeResourceIds: [],
    });
    expect(reply.text).not.toContain('+84912345678');

    // A chosen performer is the only one reported; one who cannot do the service is refused.
    const chosen = await call(
      'manager',
      `${query(branchA)}&includeNow=true&performerUserId=${actors.owner.userId}`,
    );
    expect(chosen.status, chosen.text).toBe(200);
    expect(json(chosen.text).now).toMatchObject({
      refusal: 'PERFORMER_NOT_QUALIFIED',
      performers: [],
    });

    for (const path of [query(branchA), `${query(branchA, day(2))}&includeNow=true`]) {
      const without = await call('manager', path);
      expect(without.status, without.text).toBe(200);
      expect(json(without.text)).not.toHaveProperty('now');
    }
    expect(
      codeOf(await call('manager', `${query(branchA)}&includeNow=yes`)).startsWith('422'),
    ).toBe(true);
    for (const [actor, branchId, status] of [
      ['manager', branchB, '404'],
      ['tenantB', branchA, '404'],
      ['viewOnly', branchA, '403'],
    ] as const) {
      const refused = await call(actor, `${query(branchId)}&includeNow=true`);
      expect(codeOf(refused).startsWith(status), refused.text).toBe(true);
      expect(refused.text).not.toContain('"now"');
    }
  });
  it('exposes overlapOverrideAllowed from the tenant policy (default false)', async () => {
    const date = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);
    const path = `/appointments/availability?branchId=${branchA}&serviceId=${serviceA}&date=${date}`;
    for (const actor of ['owner', 'manager'] as const) {
      const reply = await call(actor, path);
      expect(reply.status, reply.text).toBe(200);
      expect(json(reply.text).overlapOverrideAllowed).toBe(false);
    }
    try {
      await withTenant(ta, (tx) =>
        tx.execute(
          sql`UPDATE tenants SET settings = settings || jsonb_build_object('booking', coalesce(settings->'booking','{}'::jsonb) || '{"overlapPolicy":"staff_override"}'::jsonb)`,
        ),
      );
      for (const actor of ['owner', 'manager'] as const) {
        const reply = await call(actor, path);
        expect(reply.status, reply.text).toBe(200);
        expect(json(reply.text).overlapOverrideAllowed).toBe(true);
      }
    } finally {
      await withTenant(ta, (tx) =>
        tx.execute(
          sql`UPDATE tenants SET settings = settings || jsonb_build_object('booking', coalesce(settings->'booking','{}'::jsonb) - 'overlapPolicy')`,
        ),
      );
    }
  });
  it('returns startMode, exactStartAllowed and slotStepMinutes to owner and manager (S18-03c)', async () => {
    const date = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);
    const path = `/appointments/availability?branchId=${branchA}&serviceId=${serviceA}&date=${date}`;
    const setMode = (mode: 'step' | 'exact') =>
      withTenant(ta, (tx) =>
        tx.execute(
          sql`UPDATE tenants SET settings = settings || jsonb_build_object('booking', coalesce(settings->'booking','{}'::jsonb) || jsonb_build_object('startMode', ${mode}::text))`,
        ),
      );
    const setStep = (minutes: number) =>
      withTenant(ta, (tx) =>
        tx.execute(
          sql`UPDATE branch_booking_settings SET slot_step_minutes=${minutes} WHERE branch_id=${branchA}`,
        ),
      );
    const read = async (actor: 'owner' | 'manager') => {
      const reply = await call(actor, path);
      expect(reply.status, reply.text).toBe(200);
      return json(reply.text);
    };
    try {
      for (const actor of ['owner', 'manager'] as const)
        expect(await read(actor)).toMatchObject({
          startMode: 'step',
          exactStartAllowed: false,
          slotStepMinutes: 15,
        });
      await setMode('exact');
      for (const actor of ['owner', 'manager'] as const)
        expect(await read(actor)).toMatchObject({
          startMode: 'exact',
          exactStartAllowed: true,
          slotStepMinutes: 15,
        });
      await setStep(30);
      expect((await read('owner')).slotStepMinutes).toBe(30);
      const denied = await call('manager', path.replace(branchA, branchB));
      expect(codeOf(denied).startsWith('404'), denied.text).toBe(true);
    } finally {
      await setMode('step');
      await setStep(15);
    }
  });
  it('returns the same staff slots in step and exact start modes, all on the 15-minute grid (S18-03b)', async () => {
    const date = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);
    const path = `/appointments/availability?branchId=${branchA}&serviceId=${serviceA}&date=${date}`;
    const setMode = (mode: 'step' | 'exact') =>
      withTenant(ta, (tx) =>
        tx.execute(
          sql`UPDATE tenants SET settings = settings || jsonb_build_object('booking', coalesce(settings->'booking','{}'::jsonb) || jsonb_build_object('startMode', ${mode}::text))`,
        ),
      );
    const starts = async () => {
      const reply = await call('manager', path);
      expect(reply.status, reply.text).toBe(200);
      return (json(reply.text).slots as { startsAt: string }[]).map((slot) => slot.startsAt);
    };
    try {
      await setMode('step');
      const step = await starts();
      await setMode('exact');
      const exact = await starts();
      expect(step.length).toBeGreaterThan(0);
      expect(exact).toEqual(step);
      for (const startsAt of step) expect(Date.parse(startsAt) % (15 * 60_000)).toBe(0);
    } finally {
      await setMode('step');
    }
  });
  it('explains an empty day and lists eligible performers to staff only', async () => {
    const day = (offset: number) =>
      new Date(Date.now() + offset * 86400_000).toISOString().slice(0, 10);
    const query = (branchId = branchA, date = day(2)) =>
      `/appointments/availability?branchId=${branchId}&serviceId=${serviceA}&date=${date}`;
    const read = async (path: string) => {
      const reply = await call('manager', path);
      expect(reply.status, reply.text).toBe(200);
      expect(reply.text).not.toContain('+84912345678');
      return json(reply.text);
    };
    const eligible = [{ userId: actors.staff.userId, name: expect.any(String) }];

    const normal = await read(query());
    expect(normal.reason).toBeNull();
    expect(normal.performers).toEqual(eligible);

    const setShifts = (value: boolean) =>
      withTenant(ta, (tx) =>
        tx.execute(
          sql`UPDATE branch_booking_settings SET use_shifts=${value} WHERE branch_id=${branchA}`,
        ),
      );
    try {
      await setShifts(true);
      expect(await read(query())).toEqual({
        slots: [],
        reason: 'no_shift',
        performers: eligible,
        overlapOverrideAllowed: false,
        startMode: 'step',
        exactStartAllowed: false,
        slotStepMinutes: 15,
      });
    } finally {
      await setShifts(false);
    }

    const setResourceKind = (kind: string | null) =>
      withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE services SET resource_kind=${kind} WHERE id=${serviceA}`),
      );
    try {
      await setResourceKind('bed');
      expect(await read(query())).toEqual({
        slots: [],
        reason: 'no_resource',
        performers: eligible,
        overlapOverrideAllowed: false,
        startMode: 'step',
        exactStartAllowed: false,
        slotStepMinutes: 15,
      });
    } finally {
      await setResourceKind(null);
    }

    expect((await read(query(branchA, day(-2)))).reason).toBe('date_out_of_range');
    expect(await read(`${query()}&performerUserId=${actors.owner.userId}`)).toMatchObject({
      reason: 'no_performer',
      performers: [],
    });

    for (const [actor, branchId, status] of [
      ['manager', branchB, '404'],
      ['tenantB', branchA, '404'],
      ['viewOnly', branchA, '403'],
    ] as const) {
      const denied = await call(actor, query(branchId));
      expect(codeOf(denied).startsWith(status), denied.text).toBe(true);
      expect(denied.text).not.toContain('"reason"');
    }
  });
  it('returns pending count and hides customer identifiers and phone-bearing text', async () => {
    const count = await call('manager', '/appointments/pending-count');
    expect(count.status, count.text).toBe(200);
    expect(json(count.text).count).toBe(1);
    expect(json((await call('tenantB', '/appointments/pending-count')).text).count).toBe(1);
    expect(codeOf(await anonymousCall('/appointments/pending-count'))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
    expect(codeOf(await call('noView', '/appointments/pending-count'))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(codeOf(await call('approverNoView', '/appointments/pending-count'))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(
      codeOf(
        await call(
          'approverNoView',
          '/appointments?tab=pending&from=2030-01-01T00:00:00Z&to=2030-01-02T00:00:00Z',
        ),
      ),
    ).toBe('403 PERMISSION_DENIED');
    const result = json((await call('manager', '/appointments?tab=pending')).text);
    expect(result.items).toHaveLength(json(count.text).count as number);
    expect(JSON.stringify(result)).not.toContain('+84912345678');
    expect(JSON.stringify(result)).not.toContain('customerId');
    expect(JSON.stringify(result)).toContain(maskPhone('+84912345678'));
  });
  it('includes day-ten pending appointments in badge and tab with own intersected with approval scope', async () => {
    const id = uuid();
    await withTenant(ta, (tx) =>
      tx.execute(
        sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by) SELECT ${id}, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at+interval '9 days', ends_at+interval '9 days', blocked_until+interval '9 days', 'pending', 'staff', created_by FROM appointments WHERE id=${appointmentA}`,
      ),
    );
    try {
      const list = await call('staff', '/appointments?tab=pending');
      expect(list.status, list.text).toBe(200);
      expect((json(list.text).items as { id: string }[]).map((item) => item.id).sort()).toEqual(
        [appointmentA, id].sort(),
      );
      expect(json((await call('staff', '/appointments/pending-count')).text).count).toBe(2);
      const to = encodeURIComponent(new Date(Date.now() + 12 * 86400000).toISOString());
      expect(
        json((await call('staff', `/appointments?tab=pending&to=${to}`)).text).items,
      ).toHaveLength(2);
    } finally {
      await withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE appointments SET status='cancelled' WHERE id=${id}`),
      );
    }
  });
  it('leaves a past-due pending request out of the pending tab and badge, not out of the calendar', async () => {
    const cutoff = pastDueCutoffMs(Date.now());
    const past = uuid();
    const today = uuid();
    await withTenant(ta, async (tx) => {
      for (const [id, startMs] of [
        [past, cutoff - 60_000],
        [today, cutoff + 60_000],
      ] as const) {
        const start = new Date(startMs).toISOString();
        await tx.execute(
          sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by) SELECT ${id}, tenant_id, customer_id, branch_id, service_id, performer_user_id, ${start}::timestamptz, ${start}::timestamptz+interval '30 minutes', ${start}::timestamptz+interval '30 minutes', 'pending', 'staff', created_by FROM appointments WHERE id=${appointmentA}`,
        );
      }
    });
    const ids = async (key: Key, query: string) => {
      const reply = await call(key, `/appointments${query}`);
      expect(reply.status, reply.text).toBe(200);
      return (json(reply.text).items as { id: string }[]).map((item) => item.id);
    };
    const count = async (key: Key) =>
      json((await call(key, '/appointments/pending-count')).text).count;
    const iso = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
    try {
      const yesterday = iso(cutoff - 86400_000);
      for (const query of ['?tab=pending', `?tab=pending&from=${yesterday}`])
        expect((await ids('manager', query)).sort(), query).toEqual([appointmentA, today].sort());
      expect(await count('manager')).toBe(2);
      expect(await count('owner')).toBe(3);
      expect(await count('tenantB')).toBe(1);
      expect(await ids('tenantB', '?tab=pending')).toEqual([appointmentTenantB]);
      expect(await ids('manager', `?from=${yesterday}&to=${iso(cutoff + 86400_000)}`)).toContain(
        past,
      );
    } finally {
      await withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE appointments SET status='cancelled' WHERE id IN (${past}, ${today})`),
      );
    }
  });
  it('audits a phone present only in the customer name', async () => {
    const requestId = uuid();
    const id = uuid();
    await withTenant(ta, (tx) =>
      tx.execute(
        sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by) SELECT ${id}, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at+interval '20 days', ends_at+interval '20 days', blocked_until+interval '20 days', 'pending', 'staff', created_by FROM appointments WHERE id=${appointmentA}`,
      ),
    );
    const response = await call('owner', `/appointments/${id}`, { 'x-request-id': requestId });
    expect(response.status, response.text).toBe(200);
    expect(json(response.text).contactPhoneE164).toBeNull();
    expect(response.text).toContain('Lan 0912345678');
    const rows = await withTenant(
      ta,
      async (tx) =>
        (
          await tx.execute(
            sql`SELECT object_id FROM audit_logs WHERE action='customer.phone_viewed' AND request_id=${requestId}`,
          )
        ).rows,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.object_id).toBe(customerA);
  });
  it('shows full phone and audits once per customer with request context', async () => {
    const requestId = uuid();
    const response = await call('owner', '/appointments', {
      'x-request-id': requestId,
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120.0',
    });
    expect(response.status, response.text).toBe(200);
    expect(response.text).toContain('+84912345678');
    expect(response.text).toContain('Lan 0912345678');
    const after = await withTenant(
      ta,
      async (tx) =>
        (
          await tx.execute<{
            objectId: string;
            count: number;
            requestId: string;
            device: string;
            ip: string;
          }>(
            sql`SELECT object_id::text AS "objectId", count(*) OVER (PARTITION BY object_id)::int AS count, request_id::text AS "requestId", device, ip::text AS ip FROM audit_logs WHERE action='customer.phone_viewed' AND actor_kind='user' AND actor_id=${actors.owner.userId} AND request_id=${requestId}`,
          )
        ).rows,
    );
    expect(after).toHaveLength(2);
    expect(
      after.every(
        (row) =>
          row.count === 1 &&
          row.requestId === requestId &&
          row.device === 'desktop' &&
          row.ip !== '',
      ),
    ).toBe(true);
    expect(after.map(({ objectId }) => objectId).sort()).toEqual([customerA, customerB].sort());
  });
  it('does not reveal phone-bearing appointment fields or audit when phone scope exceeds customer visibility', async () => {
    const from = new Date(Date.now() + 12 * 3600_000).toISOString();
    const to = new Date(Date.now() + 3 * 86400_000).toISOString();
    const response = await call(
      'phoneBranch',
      `/appointments?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    );
    expect(response.status, response.text).toBe(200);
    expect(response.text).not.toContain('+84912345678');
    expect(response.text).not.toContain('0912345678');
    expect(response.text).toContain(maskPhone('+84912345678'));
    const audits = await withTenant(
      ta,
      async (tx) =>
        (
          await tx.execute(
            sql`SELECT 1 FROM audit_logs WHERE action='customer.phone_viewed' AND actor_kind='user' AND actor_id=${actors.phoneBranch.userId}`,
          )
        ).rows,
    );
    expect(audits).toHaveLength(0);
  });
  it('resolves merged appointment customer visibility through the surviving customer', async () => {
    const mergedId = uuid();
    const mergedAppointmentId = uuid();
    await withTenant(ta, async (tx) => {
      await tx.execute(
        sql`INSERT INTO customers (id, tenant_id, source, full_name, merged_into_id, merged_at) VALUES (${mergedId}, ${ta}, 'manual', 'Merged source', ${customerB}, now())`,
      );
      await tx.execute(
        sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES (${ta}, ${customerB}, ${actors.sale.userId}, 'sale') ON CONFLICT DO NOTHING`,
      );
      await tx.execute(
        sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by, contact_name, contact_phone_e164) SELECT ${mergedAppointmentId}, ${ta}, ${mergedId}, ${branchA}, s.id, ${actors.staff.userId}, now()+interval '4 days', now()+interval '4 days 30 minutes', now()+interval '4 days 30 minutes', 'pending', 'staff', ${actors.owner.userId}, 'Source', '+84912345678' FROM services s JOIN branch_services bs ON bs.service_id=s.id AND bs.tenant_id=s.tenant_id WHERE s.tenant_id=${ta} LIMIT 1`,
      );
    });
    const detail = json((await call('sale', `/appointments/${mergedAppointmentId}`)).text);
    expect(detail.customer).toEqual({ id: customerB, name: 'Mai' });
  });

  it('falls back to the Zalo display name when the customer has no full name', async () => {
    const zaloOnly = uuid();
    const both = uuid();
    const zaloAppointment = uuid();
    const bothAppointment = uuid();
    const insertAppointment = (appointmentId: string, customerId: string, day: number) =>
      sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by) SELECT ${appointmentId}, ${ta}, ${customerId}, ${branchA}, s.id, ${actors.staff.userId}, now()+${`${day} days`}::interval, now()+${`${day} days 30 minutes`}::interval, now()+${`${day} days 30 minutes`}::interval, 'pending', 'staff', ${actors.owner.userId} FROM services s JOIN branch_services bs ON bs.service_id=s.id AND bs.tenant_id=s.tenant_id WHERE s.tenant_id=${ta} LIMIT 1`;
    await withTenant(ta, async (tx) => {
      await tx.execute(
        sql`INSERT INTO customers (id, tenant_id, source, display_name) VALUES (${zaloOnly}, ${ta}, 'zalo', 'Hoa Zalo')`,
      );
      await tx.execute(
        sql`INSERT INTO customers (id, tenant_id, source, full_name, display_name) VALUES (${both}, ${ta}, 'zalo', 'Hoa Nguyen', 'Hoa Zalo 2')`,
      );
      await tx.execute(insertAppointment(zaloAppointment, zaloOnly, 5));
      await tx.execute(insertAppointment(bothAppointment, both, 6));
    });
    const zalo = json((await call('owner', `/appointments/${zaloAppointment}`)).text);
    expect(zalo.customer).toEqual({ id: zaloOnly, name: 'Hoa Zalo' });
    const full = json((await call('owner', `/appointments/${bothAppointment}`)).text);
    expect(full.customer).toEqual({ id: both, name: 'Hoa Nguyen' });
  });

  it('names a merged-away customer by the surviving profile first, Zalo name included', async () => {
    const survivor = uuid();
    const source = uuid();
    const appointmentId = uuid();
    await withTenant(ta, async (tx) => {
      await tx.execute(
        sql`INSERT INTO customers (id, tenant_id, source, display_name) VALUES (${survivor}, ${ta}, 'zalo', 'Survivor Zalo')`,
      );
      await tx.execute(
        sql`INSERT INTO customers (id, tenant_id, source, full_name, merged_into_id, merged_at) VALUES (${source}, ${ta}, 'manual', 'Old Full Name', ${survivor}, now())`,
      );
      await tx.execute(
        sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by) SELECT ${appointmentId}, ${ta}, ${source}, ${branchA}, s.id, ${actors.staff.userId}, now()+interval '7 days', now()+interval '7 days 30 minutes', now()+interval '7 days 30 minutes', 'pending', 'staff', ${actors.owner.userId} FROM services s JOIN branch_services bs ON bs.service_id=s.id AND bs.tenant_id=s.tenant_id WHERE s.tenant_id=${ta} LIMIT 1`,
      );
    });
    const detail = json((await call('owner', `/appointments/${appointmentId}`)).text);
    expect(detail.customer).toEqual({ id: survivor, name: 'Survivor Zalo' });
  });

  // S35-01e: the list name rule (alias, else `<code> - <name>`, else name) on the appointment reads.
  type Names = { nickname?: string; code?: string; fullName?: string; displayName?: string };
  let nameDay = 40;
  async function namedCustomer(names: Names, mergedInto?: string) {
    const id = uuid();
    await withTenant(ta, (tx) =>
      tx.execute(sql`INSERT INTO customers
        (id, tenant_id, source, full_name, display_name, nickname, customer_code, merged_into_id, merged_at)
        VALUES (${id}, ${ta}, 'manual', ${names.fullName ?? null}, ${names.displayName ?? null},
          ${names.nickname ?? null}, ${names.code ?? null}, ${mergedInto ?? null}::uuid,
          ${mergedInto === undefined ? null : new Date().toISOString()}::timestamptz)`),
    );
    return id;
  }
  async function appointmentFor(customerId: string) {
    const id = uuid();
    const day = ++nameDay;
    await withTenant(ta, (tx) =>
      tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
          performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
        VALUES (${id}, ${ta}, ${customerId}, ${branchA}, ${serviceA}, ${actors.staff.userId},
          now() + make_interval(days => ${day}),
          now() + make_interval(days => ${day}, mins => 30),
          now() + make_interval(days => ${day}, mins => 30),
          'pending', 'staff', ${actors.owner.userId})`),
    );
    return id;
  }
  const detailOf = async (key: Key, id: string, headers: Record<string, string> = {}) => {
    const reply = await call(key, `/appointments/${id}`, headers);
    expect(reply.status, reply.text).toBe(200);
    return json(reply.text) as { customer: { id: string | null; name: string } };
  };
  const phoneViews = (requestId: string) =>
    withTenant(
      ta,
      async (tx) =>
        (
          await tx.execute<{ objectId: string }>(
            sql`SELECT object_id::text AS "objectId" FROM audit_logs
              WHERE action='customer.phone_viewed' AND request_id=${requestId}`,
          )
        ).rows,
    );

  it.each<[string, Names, string]>([
    [
      'the alias over code and name',
      { nickname: 'Chi Alias', code: 'KH-01', fullName: 'Lan' },
      'Chi Alias',
    ],
    [
      'code and full name',
      { code: 'KH-02', fullName: 'Lan', displayName: 'Lan Zalo' },
      'KH-02 - Lan',
    ],
    ['code and Zalo name', { code: 'KH-03', displayName: 'Lan Zalo' }, 'KH-03 - Lan Zalo'],
    ['the code alone', { code: 'KH-04' }, 'KH-04'],
    // A tab passes the database blank check (btrim strips spaces only) but is blank to the rule.
    ['the name alone for a blank code', { code: '\t', fullName: 'Lan' }, 'Lan'],
  ])('names the appointment customer by %s', async (_name, names, expected) => {
    const customerId = await namedCustomer(names);
    const id = await appointmentFor(customerId);
    expect((await detailOf('owner', id)).customer).toEqual({ id: customerId, name: expected });
    expect(codeOf(await call('tenantB', `/appointments/${id}`))).toBe('404 NOT_FOUND');
  });

  it('takes the alias, code and name of the surviving profile, never the merged source code', async () => {
    const survivor = await namedCustomer({ fullName: 'Survivor Name' });
    const source = await namedCustomer(
      { nickname: 'Source alias', code: 'SRC-01', fullName: 'Old Name' },
      survivor,
    );
    const id = await appointmentFor(source);
    const update = (nickname: string | null, code: string | null) =>
      withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE customers SET nickname=${nickname}, customer_code=${code}
          WHERE id=${survivor}`),
      );
    expect((await detailOf('owner', id)).customer).toEqual({ id: survivor, name: 'Survivor Name' });
    await update(null, 'KH-S1');
    expect((await detailOf('owner', id)).customer.name).toBe('KH-S1 - Survivor Name');
    await update('Survivor alias', 'KH-S1');
    expect((await detailOf('owner', id)).customer.name).toBe('Survivor alias');
  });

  it('masks a phone in the name without customer.phone.full and keeps the code', async () => {
    const customerId = await namedCustomer({ code: 'KH-0042', fullName: 'Lan 0912345678' });
    const id = await appointmentFor(customerId);
    const reply = await call('manager', `/appointments/${id}`);
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text).customer).toEqual({
      id: customerId,
      name: `KH-0042 - ${maskPhonesInText('Lan 0912345678')}`,
    });
    expect(reply.text).not.toContain('0912345678');
  });

  it('audits a full-number view through an alias once', async () => {
    const customerId = await namedCustomer({ nickname: 'Lan 0912345678', fullName: 'Lan' });
    const id = await appointmentFor(customerId);
    const requestId = uuid();
    const detail = await detailOf('owner', id, { 'x-request-id': requestId });
    expect(detail.customer).toEqual({ id: customerId, name: 'Lan 0912345678' });
    expect(await phoneViews(requestId)).toEqual([{ objectId: customerId }]);
  });

  it('writes no phone view when the alias hides a number in the full name', async () => {
    const customerId = await namedCustomer({ nickname: 'Chi Lan', fullName: 'Lan 0912345678' });
    const id = await appointmentFor(customerId);
    const requestId = uuid();
    const detail = await detailOf('owner', id, { 'x-request-id': requestId });
    expect(detail.customer).toEqual({ id: customerId, name: 'Chi Lan' });
    expect(await phoneViews(requestId)).toEqual([]);
  });

  it('gives a viewer without customer.view neither the name, the alias nor the code', async () => {
    const id = await appointmentFor(
      await namedCustomer({ nickname: 'Hidden alias', code: 'KH-HIDDEN', fullName: 'Hidden' }),
    );
    const reply = await call('staff', `/appointments/${id}`);
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text).customer).toEqual({ id: null, name: 'Khách' });
    expect(reply.text).not.toContain('KH-HIDDEN');
    expect(reply.text).not.toContain('Hidden');
  });

  it('drops the name and the code on the call after the customer assignment is removed', async () => {
    const customerId = await namedCustomer({ code: 'KH-SCOPE', fullName: 'Scoped' });
    const id = await appointmentFor(customerId);
    await withTenant(ta, (tx) =>
      tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
        VALUES (${ta}, ${customerId}, ${actors.phoneBranch.userId}, 'sale')`),
    );
    expect((await detailOf('phoneBranch', id)).customer.name).toBe('KH-SCOPE - Scoped');
    await withTenant(ta, (tx) =>
      tx.execute(sql`DELETE FROM customer_assignees
        WHERE customer_id=${customerId} AND user_id=${actors.phoneBranch.userId}`),
    );
    const reply = await call('phoneBranch', `/appointments/${id}`);
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text).customer).toEqual({ id: null, name: 'Khách' });
    expect(reply.text).not.toContain('KH-SCOPE');
  });
});
