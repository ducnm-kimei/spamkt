// S5-16b (permissions.md §7.4.5, §7.5; invariants 1, 2, 7): the four S5 notification kinds against
// one hand-written recipient table (support/shift-recipients.ts). The real shift.notify runner
// writes the notifications; the real push.notify runner delivers them with Postgres/Valkey,
// sessions, permissions and subscriptions; only the PushTransport records delivery. Expected
// recipients come from each actor's hand-written grants, never from production scope code.
import { createLogger } from '@spamkt/logger';
import { JOB_CATALOGUE } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { announceShiftChange } from '../../src/modules/shift/shift-notify.js';
import {
  createPushDeliveryHandlers,
  type PushDeliveryDeps,
  type PushJob,
} from '../../src/modules/push/push-delivery.js';
import { GENERIC_PUSH_BODY, GENERIC_PUSH_TITLE } from '../../src/modules/push/push-payload.js';
import type { PushTransport } from '../../src/modules/push/push-transport.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { addRoleHolder, addRoleWithGrants } from '../support/permission-world.js';
import {
  addDevice,
  pushCrypto,
  pushTenant,
  staffWithDevice,
  type Device,
  type PushTenant,
} from '../support/push-world.js';
import { config, openSession } from '../support/session-http.js';
import {
  shiftRecipientMatches,
  SHIFT_RECIPIENT_RULES,
  type ShiftActor,
  type ShiftGrantKey,
  type ShiftGrantScope,
  type ShiftRecipientName,
  type ShiftSubject,
} from '../support/shift-recipients.js';

type Grants = Partial<Record<ShiftGrantKey, ShiftGrantScope>>;
interface ActorRef {
  readonly name: string;
  readonly userId: string;
  readonly roleId: string;
  readonly device: Device;
  readonly access: ShiftActor;
}

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const permissions = new PermissionsService(new PermissionCache(redis));
const sent: { who: string; kind: string; id: string; payload: Record<string, unknown> }[] = [];
const actorByEndpoint = new Map<string, string>();
const transport: PushTransport = async (subscription, payload) => {
  const parsed = JSON.parse(payload) as Record<string, unknown>;
  sent.push({
    who: actorByEndpoint.get(subscription.endpoint) ?? 'unknown-actor',
    kind: String(parsed.kind),
    id: String(parsed.id),
    payload: parsed,
  });
  return { statusCode: 201 };
};
const deps: PushDeliveryDeps = {
  config: {
    push: {
      publicKey: 'synthetic-shift-public-key',
      subject: 'mailto:synthetic@spamkt.vn',
      privateKey: () => 'synthetic-shift-private-key',
    },
    pushDelivery: { enabled: true, userCap: 100, userWindowS: 3600, cooldownS: 1 },
  },
  permissions,
  crypto: pushCrypto,
  redis,
  logger: createLogger('debug', { write: () => undefined }),
  transport,
};
const pushNotify = createPushDeliveryHandlers(deps)['push.notify']![1] as JobRunner;
const shiftNotify = WORKER_REGISTRATIONS.filter((r) => r.queue === 'reminder')
  .flatMap((r) => Object.entries(r.handlers))
  .find(([key]) => key === 'shift.notify')?.[1]?.[1] as JobRunner;
const jobOf = (tenantId: string): PushJob => ({
  tenantId,
  jobId: uuidv7(),
  inTenant: (fn) => withTenant(tenantId, fn),
  delay: async () => {
    throw new Error('UNEXPECTED_DELAY');
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});

type NotifyInput = ReturnType<(typeof JOB_CATALOGUE)['shift.notify']['data'][1]['parse']>;
const MANAGER: Grants = {
  'shift.manage': 'branch',
  'shift.view': 'branch',
  'appointment.view': 'branch',
  'appointment.approve': 'branch',
};
const TECHNICIAN: Grants = { 'shift.view': 'own', 'shift.register': 'own' };
const PLAN: readonly [string, 'q1' | 'q3', Grants][] = [
  ['managerQ1', 'q1', MANAGER],
  ['revocable', 'q1', MANAGER],
  ['managerQ3', 'q3', MANAGER],
  ['technicianA', 'q1', TECHNICIAN],
  ['technicianB', 'q1', TECHNICIAN],
  ['viewerQ1', 'q1', { 'shift.view': 'branch' }],
  ['nobody', 'q1', {}],
];

let main: PushTenant;
let foreign: PushTenant;
let foreignOwner: ActorRef;
const actors: ActorRef[] = [];
const ids = {
  requestA: uuidv7(), // pending, filed by A
  requestCreated: uuidv7(), // approved, created for A by manager Q1
  requestApproved: uuidv7(), // approved by manager Q1, filed by A
  requestLost: uuidv7(), // pending, used for the lost-permission case
  requestCancelled: uuidv7(),
  appointment: uuidv7(),
};
const actor = (name: string) => actors.find((x) => x.name === name)!;

async function clearClaims() {
  for (const tenant of [main, foreign]) {
    const keys: string[] = [];
    for await (const batch of redis.scanStream({
      match: `spamkt:push:*${tenant.tenantId}*`,
      count: 1000,
    }))
      keys.push(...(batch as string[]));
    if (keys.length > 0) await redis.del(...keys);
  }
}
const reset = async () => {
  sent.length = 0;
  await clearClaims();
};

async function addMember(tenant: PushTenant, name: string, loc: 'q1' | 'q3', grants: Grants) {
  const roleId = await addRoleWithGrants(
    tenant,
    Object.entries(grants).map(([permission, scope]) => ({ permission, scope })) as never,
  );
  const userId = await addRoleHolder(tenant, roleId, loc);
  const { sid } = await openSession(tenant.tenantId, userId);
  const device = await addDevice(tenant, { userId, sid });
  actorByEndpoint.set(device.endpoint, name);
  const ref: ActorRef = {
    name,
    userId,
    roleId,
    device,
    access: { key: name, branches: [loc], grants },
  };
  return ref;
}

beforeAll(async () => {
  main = await pushTenant(uuidv7());
  foreign = await pushTenant(uuidv7());
  for (const [name, loc, grants] of PLAN) actors.push(await addMember(main, name, loc, grants));
  const owner = await staffWithDevice(foreign, [{ role: 'owner', loc: 'chain' }]);
  actorByEndpoint.set(owner.device.endpoint, 'foreignOwner');
  foreignOwner = {
    name: 'foreignOwner',
    userId: owner.userId,
    roleId: '',
    device: owner.device,
    access: {
      key: 'foreignOwner',
      tenant: 'foreign',
      branches: ['q1', 'q3'],
      grants: {
        'shift.manage': 'all',
        'shift.view': 'all',
        'appointment.view': 'all',
        'appointment.approve': 'all',
      },
    },
  };
  for (const tenant of [main, foreign])
    await withTenant(tenant.tenantId, (tx) =>
      updateTenantProfile(tx, tenant.tenantId, { pushPrivacy: true }),
    );
  const serviceId = uuidv7();
  const customerId = uuidv7();
  const a = actor('technicianA').userId;
  const manager = actor('managerQ1').userId;
  const leave = (
    id: string,
    day: string,
    status: string,
    requestedBy: string,
    decidedBy: string | null,
  ) =>
    sql`INSERT INTO time_off_requests
      (id,tenant_id,branch_id,user_id,starts_at,ends_at,all_day,reason,status,requested_by,
       decided_by,decided_at)
      VALUES (${id},${main.tenantId},${main.q1},${a},${`2030-${day}T00:00:00Z`},
        ${`2030-${day}T23:00:00Z`},true,'PRIVATE-REASON',${status},${requestedBy},
        ${decidedBy}::uuid,CASE WHEN ${decidedBy}::uuid IS NULL THEN NULL ELSE now() END)`;
  await withTenant(main.tenantId, async (tx) => {
    for (const name of ['technicianA', 'technicianB'])
      await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
        VALUES (${main.tenantId},${main.q1},${actor(name).userId})`);
    await tx.execute(leave(ids.requestA, '01-02', 'pending', a, null));
    await tx.execute(leave(ids.requestCreated, '02-02', 'approved', manager, manager));
    await tx.execute(leave(ids.requestApproved, '03-02', 'approved', a, manager));
    await tx.execute(leave(ids.requestLost, '04-02', 'pending', a, null));
    await tx.execute(leave(ids.requestCancelled, '05-02', 'cancelled', a, null));
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes)
      VALUES (${serviceId},${main.tenantId},${`Shift push service ${serviceId}`},30)`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${main.tenantId},${main.q1},${serviceId})`);
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,primary_branch_id,source,full_name)
      VALUES (${customerId},${main.tenantId},${main.q1},'manual','Private shift push customer')`);
    await tx.execute(sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,
       starts_at,ends_at,blocked_until)
      VALUES (${ids.appointment},${main.tenantId},${customerId},${main.q1},${serviceId},${a},
        'pending','staff',${manager},now()+interval '2 days',now()+interval '2 days 30 minutes',
        now()+interval '2 days 35 minutes')`);
  });
}, 180_000);

beforeEach(async () => reset());
afterAll(async () => {
  await clearClaims();
  redis.disconnect();
  await closeDatabase();
});

const input = (kind: NotifyInput['kind'], refId: string, rest: Partial<NotifyInput> = {}) =>
  JOB_CATALOGUE['shift.notify'].data[1].parse({
    kind,
    refId,
    branchId: main.q1,
    opId: uuidv7(),
    actorId: null,
    userIds: [],
    appointmentIds: [],
    ...rest,
  });
const run = (data: NotifyInput, tenant: PushTenant = main) =>
  shiftNotify.run(data, jobOf(tenant.tenantId));

/** Notifications written by the runner for this kind and target (own rows are never matched). */
async function produced(data: NotifyInput) {
  const { rows } = await withTenant(main.tenantId, (tx) =>
    tx.execute<{ id: string; userId: string; refId: string }>(sql`SELECT id::text AS id,
        user_id::text AS "userId", ref_id::text AS "refId" FROM notifications
      WHERE kind=${data.kind} AND ref_id=${data.refId}::uuid
        AND dedupe_key NOT LIKE 'shift-matrix:%'
        AND (${data.kind === 'time_off_requested' || data.kind === 'time_off_decided'}::boolean
          OR dedupe_key LIKE ${`%${data.opId}%`})`),
  );
  return rows;
}
async function createNotification(who: ActorRef, kind: string, refId: string) {
  const id = uuidv7();
  await withTenant(main.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO notifications
      (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
      VALUES (${id},${main.tenantId},${who.userId},${kind},NULL,${refId}::uuid,
        ${`shift-matrix:${id}`})`),
  );
  return id;
}
const nameOf = (userId: string) => actors.find((x) => x.userId === userId)?.name ?? 'unknown-actor';

function expected(
  channel: 'notification' | 'push',
  name: ShiftRecipientName,
  subject: ShiftSubject,
  access: (x: ActorRef) => ShiftActor = (x) => x.access,
) {
  const rule = SHIFT_RECIPIENT_RULES.find((r) => r.channel === channel && r.name === name)!;
  return [...actors, foreignOwner]
    .filter((x) => shiftRecipientMatches(rule, access(x), subject))
    .map((x) => x.name)
    .sort();
}
const sentTo = (kind: string, refId: string) =>
  sent
    .filter((s) => s.kind === kind && s.id === refId)
    .map((s) => s.who)
    .sort();

/** Notification step, then push step (privacy mode on: generic text, id and kind only). */
async function check(
  data: NotifyInput,
  subject: ShiftSubject,
  { everyone }: { everyone: boolean },
  access?: (x: ActorRef) => ShiftActor,
) {
  const name = data.kind;
  await run(data);
  const rows = await produced(data);
  expect(rows.map((r) => nameOf(r.userId)).sort(), `${name} notifications`).toEqual(
    expected('notification', name, subject, access),
  );
  await reset();
  // Push re-checks the audience at send time. For kinds whose push audience is exactly the
  // table, a notification for every actor must still reach table recipients only.
  const pushed = everyone
    ? await Promise.all(actors.map((x) => createNotification(x, name, data.refId)))
    : rows.map((r) => r.id);
  for (const id of pushed) await pushNotify.run({ notificationId: id }, jobOf(main.tenantId));
  expect(sentTo(name, data.refId), `${name} push`).toEqual(expected('push', name, subject, access));
  expect(sent.every((s) => s.who !== 'unknown-actor')).toBe(true);
  for (const s of sent)
    expect(s.payload).toEqual({
      v: 1,
      kind: name,
      id: data.refId,
      title: GENERIC_PUSH_TITLE,
      body: GENERIC_PUSH_BODY,
    });
  return rows;
}

describe('time_off_requested', () => {
  it('request filed by A: manager Q1 is notified and pushed; A, manager Q3 and others are not', async () => {
    const data = input('time_off_requested', ids.requestA);
    await check(
      data,
      { tenant: 'main', branchId: 'q1', personKey: 'technicianA', requesterKey: 'technicianA' },
      { everyone: true },
    );
    expect(sentTo('time_off_requested', ids.requestA)).toEqual(['managerQ1', 'revocable']);
  });

  it('a request that is gone, cancelled, or of another tenant reaches nobody', async () => {
    for (const refId of [uuidv7(), ids.requestCancelled]) {
      const data = input('time_off_requested', refId);
      await run(data);
      expect(await produced(data)).toEqual([]);
      await reset();
      for (const x of actors)
        await pushNotify.run(
          { notificationId: await createNotification(x, 'time_off_requested', refId) },
          jobOf(main.tenantId),
        );
      expect(sent).toEqual([]);
    }
    // Same ids, tenant B: no row there, so nothing is written and nothing is pushed.
    const same = input('time_off_requested', ids.requestA);
    await run(same, foreign);
    const { rows } = await withTenant(foreign.tenantId, (tx) =>
      tx.execute(sql`SELECT 1 FROM notifications WHERE ref_id=${ids.requestA}::uuid`),
    );
    expect(rows).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('a manager who lost shift.manage before the event gets no notification and no push', async () => {
    const revocable = actor('revocable');
    // Created while the manager still had the permission, delivered after losing it.
    const earlier = await createNotification(revocable, 'time_off_requested', ids.requestLost);
    const removed = await withTenant(main.tenantId, async (tx) => {
      const res = await tx.execute<{ scope: string }>(sql`DELETE FROM role_permissions
        WHERE tenant_id=${main.tenantId} AND role_id=${revocable.roleId}::uuid
          AND permission_key='shift.manage' RETURNING scope`);
      if (res.rows[0] === undefined) throw new Error('SHIFT_MANAGE_GRANT_MISSING');
      return res.rows[0].scope;
    });
    try {
      const without = (x: ActorRef): ShiftActor =>
        x.name === 'revocable'
          ? {
              ...x.access,
              grants: {
                'shift.view': 'branch',
                'appointment.view': 'branch',
                'appointment.approve': 'branch',
              },
            }
          : x.access;
      const data = input('time_off_requested', ids.requestLost);
      await run(data);
      const rows = (await produced(data)).filter((r) => r.id !== earlier);
      expect(rows.map((r) => nameOf(r.userId)).sort()).toEqual(
        expected(
          'notification',
          'time_off_requested',
          { tenant: 'main', branchId: 'q1', personKey: 'technicianA', requesterKey: 'technicianA' },
          without,
        ),
      );
      expect(rows.map((r) => nameOf(r.userId))).not.toContain('revocable');
      await reset();
      await pushNotify.run({ notificationId: earlier }, jobOf(main.tenantId));
      for (const r of rows) await pushNotify.run({ notificationId: r.id }, jobOf(main.tenantId));
      expect(sent.filter((s) => s.who === 'revocable')).toEqual([]);
      expect(sentTo('time_off_requested', ids.requestLost)).toEqual(['managerQ1']);
    } finally {
      await withTenant(main.tenantId, (tx) =>
        tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
          VALUES (${main.tenantId},${revocable.roleId}::uuid,'shift.manage',${removed})`),
      );
    }
  }, 120_000);
});

describe('time_off_decided', () => {
  it('leave created by manager Q1 for A (approved): only A; the creator gets nothing', async () => {
    await check(
      input('time_off_decided', ids.requestCreated, { actorId: actor('managerQ1').userId }),
      {
        tenant: 'main',
        branchId: 'q1',
        personKey: 'technicianA',
        requesterKey: 'managerQ1',
        deciderKey: 'managerQ1',
      },
      { everyone: true },
    );
    expect(sentTo('time_off_decided', ids.requestCreated)).toEqual(['technicianA']);
  });
});

describe('appointments_affected and time_off_decided after one approval', () => {
  it('requester gets time_off_decided; approvers of Q1 get appointments_affected; manager Q3 none', async () => {
    await check(
      input('time_off_decided', ids.requestApproved),
      {
        tenant: 'main',
        branchId: 'q1',
        personKey: 'technicianA',
        requesterKey: 'technicianA',
        deciderKey: 'managerQ1',
      },
      { everyone: true },
    );
    expect(sentTo('time_off_decided', ids.requestApproved)).toEqual(['technicianA']);

    await reset();
    const affected = input('appointments_affected', main.q1, {
      appointmentIds: [ids.appointment],
    });
    await check(affected, { tenant: 'main', branchId: 'q1' }, { everyone: true });
    expect(sentTo('appointments_affected', main.q1)).toEqual(['managerQ1', 'revocable']);
  });
});

describe('shift_changed', () => {
  it('a three-day change for A gives A exactly one notification and one push', async () => {
    const manager = actor('managerQ1');
    const a = actor('technicianA');
    const data = await withTenant(main.tenantId, async (tx) => {
      const before = await tx.execute<{ id: string }>(sql`SELECT id FROM outbox_events
        WHERE event_type='queue.job' AND payload->>'type'='shift.notify'`);
      await announceShiftChange(tx, {
        branchId: main.q1,
        userIds: [a.userId],
        fromDate: '2030-06-03',
        toDate: '2030-06-05',
        actorId: manager.userId,
        affectedAppointmentIds: [],
      });
      const after = await tx.execute<{ id: string; payload: { data: NotifyInput } }>(sql`
        SELECT id,payload FROM outbox_events
        WHERE event_type='queue.job' AND payload->>'type'='shift.notify'`);
      const seen = new Set(before.rows.map((r) => r.id));
      const fresh = after.rows.filter((r) => !seen.has(r.id)).map((r) => r.payload.data);
      expect(fresh.map((j) => j.kind)).toEqual(['shift_changed']);
      return JOB_CATALOGUE['shift.notify'].data[1].parse(fresh[0]);
    });
    const rows = await check(
      data,
      {
        tenant: 'main',
        branchId: 'q1',
        peopleKeys: ['technicianA'],
        changerKey: 'managerQ1',
      },
      { everyone: false },
    );
    expect(rows.map((r) => r.userId)).toEqual([a.userId]);
    expect(sentTo('shift_changed', main.q1)).toEqual(['technicianA']);
    // A retry of the same job adds neither a notification nor a push.
    await run(data);
    expect((await produced(data)).map((r) => r.userId)).toEqual([a.userId]);
  });

  it('a listed person without shift.view of the branch is not notified', async () => {
    const data = input('shift_changed', main.q1, {
      userIds: [actor('nobody').userId, actor('technicianB').userId],
    });
    await check(
      data,
      { tenant: 'main', branchId: 'q1', peopleKeys: ['nobody', 'technicianB'] },
      { everyone: false },
    );
    expect(sentTo('shift_changed', main.q1)).toEqual(['technicianB']);
  });
});
