// S5-10b (permissions.md §7.4.5; US-SHF-09; invariants 2, 8): every shift / time-off writer emits its
// outbox event and `shift.notify` job in the SAME transaction as the write, and the job, run as the
// worker would, notifies exactly the people the scope code allows. Real HTTP over the Compose DB;
// jobs are read from the outbox (`queue.job`) and executed by the registered runner. Expected
// recipients are written by hand from the fixture grants (see `roles` below).
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { JOB_CATALOGUE, localDateTimeToUtcMs, utcMsToLocal } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { send } from '../support/http.js';
import { config, json, type Server, type SignedIn, signedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key = 'owner' | 'manager' | 'register' | 'viewer' | 'approver';
let server: Server;
let tenant: string;
let A: string;
let templateId: string;
let actors: Record<Key, SignedIn>;
const service = uuid();
const customer = uuid();

const dayOf = (offset: number) =>
  new Date(Date.parse(utcMsToLocal(Date.now()).date) + offset * 86_400_000)
    .toISOString()
    .slice(0, 10);
const mondayAfter = (offset: number) => {
  const d = new Date(Date.parse(dayOf(offset)));
  d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7));
  return d.toISOString().slice(0, 10);
};
const call = (key: Key, method: string, url: string, body?: unknown) =>
  send(server.port, method, `notify.spa.localhost:${server.port}`, url, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const doneJobs = new Set<string>();
const seenOutbox = new Set<string>();
const seenNotices = new Set<string>();

async function runJobs() {
  const rows = await withTenant(tenant, async (tx) =>
    (
      await tx.execute<{ id: string; payload: { data: Record<string, unknown> } }>(sql`
        SELECT id::text AS id, payload FROM outbox_events
        WHERE event_type = 'queue.job' AND payload->>'type' = 'shift.notify' ORDER BY id`)
    ).rows.filter((r) => !doneJobs.has(r.id)),
  );
  const runner = WORKER_REGISTRATIONS.find((r) => r.queue === 'reminder')?.handlers[
    'shift.notify'
  ]?.[1];
  if (!runner || !('run' in runner)) throw new Error('SHIFT_NOTIFY_RUNNER_MISSING');
  for (const row of rows) {
    doneJobs.add(row.id);
    const data = JOB_CATALOGUE['shift.notify'].data[1].parse(row.payload.data);
    await runner.run(data, {
      tenantId: tenant,
      jobId: uuidv5(`${data.opId}/${data.kind}`, uuidv5.URL),
      inTenant: (fn) => withTenant(tenant, fn),
      delay: async () => {
        throw new Error('UNEXPECTED_DELAY');
      },
      rateLimit: async () => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    });
  }
  return rows.length;
}
/** New outbox events of a type (not seen before) and their payloads. */
const freshOutbox = (type: string) =>
  withTenant(tenant, async (tx) => {
    const { rows } = await tx.execute<{ id: string; payload: Record<string, unknown> }>(
      sql`SELECT id::text AS id, payload FROM outbox_events WHERE event_type = ${type} ORDER BY id`,
    );
    const fresh = rows.filter((r) => !seenOutbox.has(r.id));
    for (const r of fresh) seenOutbox.add(r.id);
    return fresh.map((r) => r.payload);
  });
const freshJobs = () =>
  withTenant(tenant, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->>'type' = 'shift.notify' ORDER BY id`);
    return rows.filter((r) => !doneJobs.has(r.id)).length;
  });
/** New notifications as "kind:userKey", sorted. */
async function freshNotices() {
  const rows = await withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute<{ id: string; kind: string; user_id: string }>(
          sql`SELECT id::text AS id, kind, user_id::text AS user_id FROM notifications
          WHERE kind IN ('shift_changed','appointments_affected','time_off_requested','time_off_decided')`,
        )
      ).rows,
  );
  const name = (id: string) =>
    (Object.keys(actors) as Key[]).find((k) => actors[k].userId === id) ?? id;
  const fresh = rows.filter((r) => !seenNotices.has(r.id));
  for (const r of fresh) seenNotices.add(r.id);
  return fresh.map((r) => `${r.kind}:${name(r.user_id)}`).sort();
}
const jobCount = () =>
  withTenant(tenant, async (tx) =>
    Number(
      (
        await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM outbox_events
          WHERE event_type = 'queue.job' AND payload->>'type' = 'shift.notify'`)
      ).rows[0]!.n,
    ),
  );
const appointmentAt = async (date: string, performer: string) => {
  const start = new Date(localDateTimeToUtcMs(date, 600)).toISOString();
  await withTenant(tenant, (tx) =>
    tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
      VALUES (${uuid()}::uuid, ${tenant}::uuid, ${customer}::uuid, ${A}::uuid, ${service}::uuid,
        ${performer}::uuid, ${start}::timestamptz, ${start}::timestamptz + interval '30 minutes',
        ${start}::timestamptz + interval '35 minutes', 'confirmed', 'staff', ${actors.owner.userId}::uuid)`),
  );
};
const put = (user: Key, date: string, version: number, tpl: string | null) =>
  call('owner', 'PUT', `/branches/${A}/shifts/${actors[user].userId}/${date}`, {
    version,
    templateIds: tpl === null ? [] : [tpl],
  });

beforeAll(async () => {
  tenant = await createTestTenant();
  actors = Object.fromEntries(
    await Promise.all(
      (['owner', 'manager', 'register', 'viewer', 'approver'] as const).map(
        async (key) => [key, await signedIn(tenant, `Notify ${key}`)] as const,
      ),
    ),
  ) as Record<Key, SignedIn>;
  A = uuid();
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values({ id: A, tenantId: tenant, name: 'A' });
    const ids = await seedSystemRoles(tx, tenant);
    // owner: chain owner. manager: shift.manage + shift.view (branch). register: shift.register +
    // shift.view (own). viewer: shift.view (own) only. approver: appointment.view + approve (branch).
    const grants: Record<string, [string, string][]> = {
      manager: [
        ['shift.manage', 'branch'],
        ['shift.view', 'branch'],
      ],
      register: [
        ['shift.register', 'own'],
        ['shift.view', 'own'],
      ],
      viewer: [['shift.view', 'own']],
      approver: [
        ['appointment.view', 'branch'],
        ['appointment.approve', 'branch'],
      ],
    };
    await tx.insert(userBranchRoles).values({
      tenantId: tenant,
      userId: actors.owner.userId,
      roleId: ids.owner,
      branchId: null,
    });
    for (const [key, list] of Object.entries(grants)) {
      const roleId = uuid();
      await tx
        .insert(roles)
        .values({ id: roleId, tenantId: tenant, name: `Notify ${key} ${roleId}` });
      await tx.insert(rolePermissions).values(
        list.map(([permissionKey, scope]) => ({
          tenantId: tenant,
          roleId,
          permissionKey: permissionKey as never,
          scope: scope as never,
        })),
      );
      await tx.insert(userBranchRoles).values({
        tenantId: tenant,
        userId: actors[key as Key].userId,
        roleId,
        branchId: A,
      });
    }
    for (const key of ['manager', 'register', 'viewer'] as const)
      await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
        VALUES (${tenant}::uuid, ${A}::uuid, ${actors[key].userId}::uuid)`);
    await tx.execute(sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, use_shifts)
      VALUES (${tenant}::uuid, ${A}::uuid, true)`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES (${service}::uuid, ${tenant}::uuid, 'Treatment', 30)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${tenant}::uuid, ${A}::uuid, ${service}::uuid)`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
      VALUES (${customer}::uuid, ${tenant}::uuid, ${A}::uuid, 'manual')`);
  });
  const app = await createApp(config, createLogger('silent'), [], {
    tenantResolver: { resolve: async () => tenant },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
  const created = await call('owner', 'POST', `/branches/${A}/shift-templates`, {
    name: `Afternoon ${uuid()}`,
    segments: [{ startsLocal: '14:00', endsLocal: '17:00' }],
  });
  expect(created.status, created.text).toBe(201);
  templateId = String(json(created.text).id);
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('shifts', () => {
  it('setDay with an affected appointment: one outbox event, shift_changed to the person, appointments_affected to the approver', async () => {
    const date = dayOf(40);
    await appointmentAt(date, actors.register.userId);
    await freshOutbox('shift.changed');
    const res = await put('register', date, 0, templateId);
    expect(res.status, res.text).toBe(200);
    expect(await freshOutbox('shift.changed')).toEqual([
      { branchId: A, userIds: [actors.register.userId], fromDate: date, toDate: date },
    ]);
    expect(await runJobs()).toBe(2);
    // actor (owner) is excluded; the approver is not a viewer of the shift; viewer is not listed.
    expect(await freshNotices()).toEqual(
      ['appointments_affected:approver', 'shift_changed:register'].sort(),
    );
  });

  it('copyWeek of three people: one outbox event, each person one shift_changed', async () => {
    const monday = mondayAfter(70);
    const people = ['manager', 'register', 'viewer'] as const;
    for (const key of people) expect((await put(key, monday, 0, templateId)).status).toBe(200);
    await runJobs();
    await freshOutbox('shift.changed');
    await freshNotices();
    const res = await call('owner', 'POST', `/branches/${A}/shifts/copy-week`, {
      sourceWeekStart: monday,
      repeatWeeks: 1,
    });
    expect(res.status, res.text).toBe(200);
    const events = await freshOutbox('shift.changed');
    expect(events).toHaveLength(1);
    expect(events[0]!.userIds).toEqual(people.map((k) => actors[k].userId).sort());
    await runJobs();
    expect(await freshNotices()).toEqual(people.map((k) => `shift_changed:${k}`).sort());
  });

  it('setDay that changes nothing, and a refused setDay, write no outbox event and no job', async () => {
    const date = dayOf(90);
    await freshOutbox('shift.changed');
    const before = await jobCount();
    expect((await put('register', date, 0, null)).status).toBe(200); // version 0, no template: no-op
    const stale = await put('register', date, 5, templateId); // version conflict
    expect(stale.status).toBe(409);
    expect(await freshOutbox('shift.changed')).toEqual([]);
    expect(await jobCount()).toBe(before);
  });
});

describe('time off', () => {
  const create = (key: Key, date: string, extra: Record<string, unknown> = {}) =>
    call(key, 'POST', `/branches/${A}/time-off`, {
      allDay: true,
      fromDate: date,
      toDate: date,
      ...extra,
    });

  it('a request: outbox time_off.requested + job; managers are told, the requester is not', async () => {
    await freshOutbox('time_off.requested');
    const res = await create('register', dayOf(100));
    expect(res.status, res.text).toBe(201);
    const id = json(res.text).id as string;
    expect(await freshOutbox('time_off.requested')).toEqual([
      { requestId: id, branchId: A, userId: actors.register.userId, status: 'pending' },
    ]);
    await runJobs();
    expect(await freshNotices()).toEqual(
      ['time_off_requested:manager', 'time_off_requested:owner'].sort(),
    );
  });

  it('a manager creating leave for U: U gets time_off_decided, the manager does not', async () => {
    const res = await create('manager', dayOf(110), { userId: actors.register.userId });
    expect(res.status, res.text).toBe(201);
    await runJobs();
    expect(await freshNotices()).toEqual(['time_off_decided:register']);
  });

  it('a manager creating leave for U over an appointment: U gets decided, the covering approver gets appointments_affected, the creator nothing', async () => {
    const date = dayOf(150);
    await appointmentAt(date, actors.register.userId);
    const res = await create('manager', date, { userId: actors.register.userId });
    expect(res.status, res.text).toBe(201);
    await runJobs();
    expect(await freshNotices()).toEqual(
      [
        'appointments_affected:approver',
        'appointments_affected:owner',
        'time_off_decided:register',
      ].sort(),
    );
  });

  it('approving with an affected appointment: requester gets decided, the covering approver gets appointments_affected', async () => {
    const date = dayOf(120);
    await appointmentAt(date, actors.register.userId);
    const created = await create('register', date);
    const request = json(created.text) as { id: string; version: number };
    await runJobs();
    await freshNotices();
    const res = await call('manager', 'POST', `/branches/${A}/time-off/${request.id}/approve`, {
      version: request.version,
    });
    expect(res.status, res.text).toBe(200);
    await runJobs();
    expect(await freshNotices()).toEqual(
      [
        'appointments_affected:approver',
        'appointments_affected:owner',
        'time_off_decided:register',
      ].sort(),
    );
  });

  it('rejecting has no appointments_affected; cancelling writes the cancelled outbox and no notification', async () => {
    const date = dayOf(130);
    await appointmentAt(date, actors.register.userId);
    const rejected = json((await create('register', date)).text) as { id: string; version: number };
    await runJobs();
    await freshNotices();
    const res = await call('manager', 'POST', `/branches/${A}/time-off/${rejected.id}/reject`, {
      version: rejected.version,
      reason: 'Not possible that day',
    });
    expect(res.status, res.text).toBe(200);
    await runJobs();
    expect(await freshNotices()).toEqual(['time_off_decided:register']);

    const cancelled = json((await create('register', dayOf(140))).text) as {
      id: string;
      version: number;
    };
    await runJobs();
    await freshNotices();
    await freshOutbox('time_off.cancelled');
    const done = await call('register', 'POST', `/branches/${A}/time-off/${cancelled.id}/cancel`, {
      version: cancelled.version,
    });
    expect(done.status, done.text).toBe(200);
    expect(await freshOutbox('time_off.cancelled')).toEqual([
      { requestId: cancelled.id, branchId: A, userId: actors.register.userId, status: 'cancelled' },
    ]);
    expect(await freshJobs()).toBe(0);
    expect(await freshNotices()).toEqual([]);
  });
});
