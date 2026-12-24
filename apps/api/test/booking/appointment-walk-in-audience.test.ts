// S30-05a; CLAUDE.md invariants 1, 2: walk-ins carry `source` and reach only users who may see
// them (API list and detail, and the assignment notification). No external service.
import type { AddressInfo } from 'node:net';
import { PLAN_FEATURE_CUSTOMER_APP, type Permission, type PermissionScope } from '@spamkt/shared';
import type { SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppointmentWalkInService } from '../../src/modules/booking/appointment-walk-in.service.js';
import { createAppointmentNotifyHandlers } from '../../src/modules/booking/appointment-notify.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { type SignedIn, signedIn } from '../support/session-http.js';
import { fixture, json, sql, uuid, withTenant } from './appointments-write.fixture.js';

const DAY = 86_400_000;

let f: Awaited<ReturnType<typeof fixture>>;
let day = 0;
let at: Date;

const rows = <T extends Record<string, unknown>>(query: SQL) =>
  withTenant(f.tenant, async (tx) => (await tx.execute<T>(query)).rows);
/** Noon of a day no other case uses; the server clock of the next walk-ins. */
const nextDay = () => {
  day += 1;
  at = new Date(Date.parse(f.body.startsAt) + day * DAY);
  const next = at;
  Object.assign(f.app.get(AppointmentWalkInService, { strict: false }), {
    startsAt: () => Promise.resolve(next),
  });
};

function request(
  actor: Pick<SignedIn, 'token'>,
  method: string,
  path: string,
  options: { body?: unknown; host?: string } = {},
) {
  const port = (f.app.getHttpServer().address() as AddressInfo).port;
  return send(port, method, `${options.host ?? 'write'}.spa.localhost:${port}`, path, {
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    headers: { authorization: `Bearer ${actor.token}`, 'idempotency-key': uuid() },
  });
}

async function newCustomer() {
  const id = uuid();
  await rows(
    sql`INSERT INTO customers (id, tenant_id, source) VALUES (${id}, ${f.tenant}, 'manual')`,
  );
  return id;
}

async function walkIn(
  actor: Pick<SignedIn, 'token'>,
  finish: 'start' | 'complete' = 'start',
  performerUserId: string = f.actors.staff.userId,
) {
  const reply = await request(actor, 'POST', `/customers/${await newCustomer()}/walk-in`, {
    body: { branchId: f.branch, serviceId: f.service, performerUserId, finish },
  });
  expect(reply.status, reply.text).toBe(200);
  return (json(reply.text) as { id: string }).id;
}

/** A signed-in user whose only role holds `grants`; `branchId` null is chain-wide. */
async function staffWith(
  grants: Partial<Record<Permission, PermissionScope>>,
  branchId: string | null = null,
) {
  const user = await signedIn(f.tenant, 'Desk');
  const roleId = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`INSERT INTO roles (id, tenant_id, name) VALUES (${roleId}, ${f.tenant}, ${roleId})`,
    );
    for (const [key, scope] of Object.entries(grants))
      await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
        VALUES (${f.tenant}, ${roleId}, ${key}, ${scope})`);
    await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
      VALUES (${uuid()}, ${f.tenant}, ${user.userId}, ${roleId}, ${branchId}::uuid)`);
  });
  return user;
}

const range = () =>
  `from=${new Date(at.getTime() - DAY / 2).toISOString()}&to=${new Date(at.getTime() + DAY / 2).toISOString()}`;
async function listed(actor: Pick<SignedIn, 'token'>, host?: string) {
  const reply = await request(actor, 'GET', `/appointments?${range()}`, host ? { host } : {});
  expect(reply.status, reply.text).toBe(200);
  return (json(reply.text) as { items: { id: string; source: string }[] }).items;
}

/** Runs the durable notify job as the worker does; returns the rows it left. */
async function notifications(appointmentId: string) {
  await (createAppointmentNotifyHandlers()['appointment.notify']![1] as JobRunner).run(
    { appointmentId, kind: 'appointment_assigned' },
    { inTenant: (fn: Parameters<typeof withTenant>[1]) => withTenant(f.tenant, fn) } as never,
  );
  return rows<{ kind: string; userId: string }>(
    sql`SELECT kind, user_id::text AS "userId" FROM notifications
      WHERE ref_id = ${appointmentId}::uuid`,
  );
}

beforeAll(async () => {
  f = await fixture();
  const planId = await createTestPlan(3, 10, { features: [PLAN_FEATURE_CUSTOMER_APP] });
  await insertSubscription(f.tenant, { planId, branchQuota: 3, userQuota: 10 });
}, 60_000);
afterAll(async () => {
  await f?.close();
});
beforeEach(() => nextDay());

describe('source', () => {
  it('list and detail tell a walk-in from a hand-created appointment', async () => {
    const walkedIn = await walkIn(f.actors.owner);
    nextDay();
    const reply = await f.call('owner', 'POST', '/appointments', {
      ...f.body,
      startsAt: at.toISOString(),
      status: 'confirmed',
    });
    expect(reply.status, reply.text).toBe(200);
    const byHand = (json(reply.text) as { id: string }).id;
    expect(await listed(f.actors.owner)).toMatchObject([{ id: byHand, source: 'staff' }]);
    const detail = await request(f.actors.owner, 'GET', `/appointments/${walkedIn}`);
    expect(detail.status, detail.text).toBe(200);
    expect(json(detail.text)).toMatchObject({ id: walkedIn, source: 'walk_in' });
  });
});

describe('audience', () => {
  it('lists a walk-in for the owner with its source', async () => {
    const id = await walkIn(f.actors.owner);
    expect(await listed(f.actors.owner)).toMatchObject([{ id, source: 'walk_in' }]);
  });

  it('hides it from a branch view of another branch', async () => {
    const viewer = await staffWith(
      { 'appointment.view': 'branch', 'customer.view': 'all' },
      f.other,
    );
    const id = await walkIn(f.actors.owner);
    expect(await listed(viewer)).toEqual([]);
    expect((await request(viewer, 'GET', `/appointments/${id}`)).status).toBe(404);
  });

  it('hides it from another tenant', async () => {
    const id = await walkIn(f.actors.owner);
    expect((await listed(f.actors.foreign, 'foreign')).map((item) => item.id)).not.toContain(id);
    const detail = await request(f.actors.foreign, 'GET', `/appointments/${id}`, {
      host: 'foreign',
    });
    expect(detail.status).toBe(404);
  });

  it('answers 403 without appointment.view', async () => {
    const id = await walkIn(f.actors.owner);
    const viewer = await staffWith({ 'customer.view': 'all' });
    expect((await request(viewer, 'GET', `/appointments?${range()}`)).status).toBe(403);
    expect((await request(viewer, 'GET', `/appointments/${id}`)).status).toBe(403);
  });

  it('answers 403 on the next read after the view is revoked', async () => {
    const viewer = await staffWith({ 'appointment.view': 'all', 'customer.view': 'all' });
    const id = await walkIn(f.actors.owner);
    expect((await listed(viewer)).map((item) => item.id)).toEqual([id]);
    await rows(sql`DELETE FROM user_branch_roles WHERE user_id = ${viewer.userId}`);
    expect((await request(viewer, 'GET', `/appointments/${id}`)).status).toBe(403);
  });
});

describe('assignment notification', () => {
  it('a started walk-in notifies the performer once', async () => {
    const id = await walkIn(f.actors.owner);
    expect(await notifications(id)).toEqual([
      { kind: 'appointment_assigned', userId: f.actors.staff.userId },
    ]);
  });

  it('notifies the performer who created it too (current rule)', async () => {
    const desk = await staffWith({
      'appointment.create': 'all',
      'appointment.approve': 'all',
      'appointment.view': 'all',
      'customer.view': 'all',
    });
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
        VALUES (${f.tenant}, ${f.branch}, ${desk.userId})`);
      await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
        VALUES (${f.tenant}, ${f.branch}, ${desk.userId}, ${f.service})`);
    });
    const id = await walkIn(desk, 'start', desk.userId);
    expect(await notifications(id)).toEqual([
      { kind: 'appointment_assigned', userId: desk.userId },
    ]);
  });

  it('a completed walk-in notifies nobody', async () => {
    const id = await walkIn(f.actors.owner, 'complete');
    expect(await notifications(id)).toEqual([]);
  });
});
