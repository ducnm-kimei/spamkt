// S5-10c: shift and time-off pushes; real tenant RLS, permissions, sessions and Redis; only push transport is fake.
// Expected recipients are written independently of the production scope predicates.
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createPushDeliveryHandlers,
  type PushDeliveryDeps,
  type PushJob,
} from '../../src/modules/push/push-delivery.js';
import type { ShiftPushKind } from '../../src/modules/push/push-payload.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { pushCrypto, pushTenant, staffWithDevice } from '../support/push-world.js';
import { config } from '../support/session-http.js';

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const permissions = new PermissionsService(new PermissionCache(redis));
const topics: string[] = [];
const calls: { endpoint: string; payload: string }[] = [];
const deps: PushDeliveryDeps = {
  config: {
    push: {
      publicKey: 'synthetic-schedule-public-key',
      subject: 'mailto:synthetic@spamkt.vn',
      privateKey: () => 'synthetic-schedule-private-key',
    },
    pushDelivery: { enabled: true, userCap: 100, userWindowS: 3600, cooldownS: 60 },
  },
  permissions,
  crypto: pushCrypto,
  redis,
  logger: createLogger('debug', { write: () => undefined }),
  transport: async (subscription, payload, options) => {
    topics.push(String(options.topic));
    calls.push({ endpoint: subscription.endpoint, payload });
    return { statusCode: 201 };
  },
};
const runner = createPushDeliveryHandlers(deps)['push.notify']![1] as JobRunner;
const tenants: string[] = [];
let t: Awaited<ReturnType<typeof pushTenant>>;
let foreign: Awaited<ReturnType<typeof pushTenant>>;
type Actor = Awaited<ReturnType<typeof staffWithDevice>>;
let actors: Record<'owner' | 'managerA' | 'managerB' | 'sale' | 'performer' | 'foreign', Actor>;

beforeAll(async () => {
  t = await pushTenant(uuid());
  tenants.push(t.tenantId);
  foreign = await pushTenant(uuid());
  tenants.push(foreign.tenantId);
  actors = {
    owner: await staffWithDevice(t, [{ role: 'owner', loc: 'chain' }]),
    managerA: await staffWithDevice(t, [{ role: 'manager', loc: 'q1' }]),
    managerB: await staffWithDevice(t, [{ role: 'manager', loc: 'q3' }]),
    sale: await staffWithDevice(t, [{ role: 'sale', loc: 'q1' }]),
    performer: await staffWithDevice(t, [{ role: 'technician', loc: 'q1' }]),
    foreign: await staffWithDevice(foreign, [{ role: 'owner', loc: 'chain' }]),
  };
  for (const tenant of [t, foreign])
    await withTenant(tenant.tenantId, (tx) =>
      updateTenantProfile(tx, tenant.tenantId, { pushPrivacy: true }),
    );
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${t.tenantId},${t.q1},${actors.performer.userId})`),
  );
}, 120_000);
beforeEach(() => {
  calls.length = 0;
  topics.length = 0;
});
afterAll(async () => {
  try {
    for (const tenant of tenants) {
      const keys: string[] = [];
      for await (const batch of redis.scanStream({ match: `spamkt:push:*${tenant}*`, count: 1000 }))
        keys.push(...batch);
      if (keys.length) await redis.del(...keys);
    }
  } finally {
    redis.disconnect();
    await closeDatabase();
  }
});

const job = (tenantId: string): PushJob => ({
  tenantId,
  jobId: uuid(),
  inTenant: (fn) => withTenant(tenantId, fn),
  delay: async () => {
    throw new Error('UNEXPECTED_DELAY');
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
const run = (notificationId: string, tenantId = t.tenantId) =>
  runner.run({ notificationId }, job(tenantId));

let day = 0;
/** A pending time-off request of the performer at Q.1 (the requester is the performer unless given). */
async function timeOff(requestedBy = actors.performer.userId) {
  const id = uuid();
  const d = ++day;
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO time_off_requests
      (id,tenant_id,branch_id,user_id,starts_at,ends_at,requested_by)
      VALUES (${id},${t.tenantId},${t.q1},${actors.performer.userId},
        now()+make_interval(days => ${d + 10}),now()+make_interval(days => ${d + 10}, hours => 1),
        ${requestedBy})`),
  );
  return id;
}
async function decide(id: string, status: 'approved' | 'rejected') {
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`UPDATE time_off_requests
      SET status=${status},decided_by=${actors.managerA.userId},decided_at=now() WHERE id=${id}`),
  );
}
async function notification(
  refId: string,
  actor: Actor,
  kind: ShiftPushKind,
  tenantId = t.tenantId,
) {
  const notificationId = uuid();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO notifications
    (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
    VALUES (${notificationId},${tenantId},${actor.userId},${kind},NULL,${refId},${`fixture:${notificationId}`})`),
  );
  return notificationId;
}
const endpoints = () => calls.map((call) => call.endpoint).sort();
const devicesOf = (...who: Actor[]) => who.map((actor) => actor.device.endpoint).sort();
const ALL = ['owner', 'managerA', 'managerB', 'sale', 'performer'] as const;
function expectPrivate(id: string, kind: ShiftPushKind) {
  for (const call of calls)
    expect(JSON.parse(call.payload)).toEqual({
      v: 1,
      kind,
      id,
      title: 'spamkt',
      body: 'Bạn có thông báo mới',
    });
}
async function setSettings(actor: Actor, columns: ReturnType<typeof sql>) {
  await withTenant(t.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO user_notification_settings (tenant_id,user_id)
      VALUES (${t.tenantId},${actor.userId}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`UPDATE user_notification_settings SET ${columns}
      WHERE tenant_id=${t.tenantId} AND user_id=${actor.userId}`);
  });
}

it('time_off_requested reaches only managers covering the branch, never the requester', async () => {
  const id = await timeOff();
  for (const key of ALL) await run(await notification(id, actors[key], 'time_off_requested'));
  await run(
    await notification(id, actors.foreign, 'time_off_requested', foreign.tenantId),
    foreign.tenantId,
  );
  // owner (all) and manager A (Q.1) manage; manager B (Q.3), sale and the requester do not.
  expect(endpoints()).toEqual(devicesOf(actors.owner, actors.managerA));
  expectPrivate(id, 'time_off_requested');
});

it('a manager who requested the leave does not get the manager push', async () => {
  const id = await timeOff(actors.managerA.userId);
  await run(await notification(id, actors.managerA, 'time_off_requested'));
  await run(await notification(id, actors.owner, 'time_off_requested'));
  expect(endpoints()).toEqual(devicesOf(actors.owner));
});

it('time_off_requested is not pushed once the request was decided', async () => {
  const id = await timeOff();
  const n = await notification(id, actors.managerA, 'time_off_requested');
  await decide(id, 'approved');
  await run(n);
  expect(calls).toEqual([]);
});

it('time_off_decided reaches only the requester, and only once decided', async () => {
  const id = await timeOff();
  const early = await notification(id, actors.performer, 'time_off_decided');
  await run(early); // still pending: no push
  expect(calls).toEqual([]);
  await decide(id, 'rejected');
  for (const key of ALL) await run(await notification(id, actors[key], 'time_off_decided'));
  expect(endpoints()).toEqual(devicesOf(actors.performer));
  expectPrivate(id, 'time_off_decided');
});

it('shift_changed reaches who still has shift.view at the branch, not other branches', async () => {
  for (const key of ALL) await run(await notification(t.q1, actors[key], 'shift_changed'));
  // Manager B only has shift.view at Q.3; owner, manager A, sale (view branch) and the performer do.
  expect(endpoints()).toEqual(
    devicesOf(actors.owner, actors.managerA, actors.sale, actors.performer),
  );
  expectPrivate(t.q1, 'shift_changed');
});

it('shift_changed stops after shift.view is revoked', async () => {
  const actor = await staffWithDevice(t, [{ role: 'sale', loc: 'q1' }]);
  const n = await notification(t.q1, actor, 'shift_changed');
  expect(await permissions.effectivePermissions(t.tenantId, actor.userId)).toBeDefined();
  await withTenant(t.tenantId, async (tx) => {
    await lockRbacRevision(tx);
    await tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id=${actor.userId}`);
  });
  await run(n);
  expect(calls).toEqual([]);
});

it('appointments_affected needs appointment.view and appointment.approve covering the branch', async () => {
  for (const key of ALL) await run(await notification(t.q1, actors[key], 'appointments_affected'));
  // Sale and performer can view but not approve; manager B approves at Q.3 only.
  expect(endpoints()).toEqual(devicesOf(actors.owner, actors.managerA));
  expectPrivate(t.q1, 'appointments_affected');
});

it('a notification of another tenant stays in its tenant', async () => {
  const n = await notification(t.q1, actors.foreign, 'shift_changed', foreign.tenantId);
  await run(n, foreign.tenantId);
  expect(calls.some((call) => call.endpoint === actors.owner.device.endpoint)).toBe(false);
});

it('a read notification is not pushed', async () => {
  const n = await notification(t.q1, actors.owner, 'shift_changed');
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`UPDATE notifications SET read_at=now() WHERE id=${n}`),
  );
  await run(n);
  expect(calls).toEqual([]);
});

it('kindsDisabled suppresses shift_changed only', async () => {
  const actor = await staffWithDevice(t, [{ role: 'manager', loc: 'q1' }]);
  await setSettings(actor, sql`kinds_disabled=ARRAY['shift_changed']`);
  await run(await notification(t.q1, actor, 'shift_changed'));
  expect(calls).toEqual([]);
  await run(await notification(t.q1, actor, 'appointments_affected'));
  expect(endpoints()).toEqual(devicesOf(actor));
});

it.each(['disabled', 'quiet'] as const)('%s settings suppress a schedule push', async (mode) => {
  const actor = await staffWithDevice(t, [{ role: 'manager', loc: 'q1' }]);
  const now = new Date();
  const localMinute = ((now.getUTCHours() + 7) % 24) * 60 + now.getUTCMinutes();
  const hhmm = (minute: number) => {
    const wrapped = (minute + 1440) % 1440;
    return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`;
  };
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO user_notification_settings
      (tenant_id,user_id,push_enabled,quiet_enabled,quiet_start,quiet_end)
      VALUES (${t.tenantId},${actor.userId},${mode !== 'disabled'},${mode === 'quiet'},
        ${hhmm(localMinute - 60)}::time,${hhmm(localMinute + 60)}::time)`),
  );
  const n = await notification(t.q1, actor, 'shift_changed');
  const quiet = createPushDeliveryHandlers({ ...deps, now: () => now })[
    'push.notify'
  ]![1] as JobRunner;
  await quiet.run({ notificationId: n }, job(t.tenantId));
  expect(calls).toEqual([]);
  await setSettings(actor, sql`push_enabled=true,quiet_enabled=false`);
  await run(n);
  expect(endpoints()).toEqual(devicesOf(actor));
});

it('one user in both audiences of a branch gets both pushes, on different topics', async () => {
  const manager = await staffWithDevice(t, [{ role: 'manager', loc: 'q1' }]); // fresh: own cooldown
  await run(await notification(t.q1, manager, 'shift_changed'));
  await run(await notification(t.q1, manager, 'appointments_affected'));
  expect(calls.map((call) => JSON.parse(call.payload).kind)).toEqual([
    'shift_changed',
    'appointments_affected',
  ]);
  expect(topics).toHaveLength(2);
  expect(new Set(topics).size).toBe(2);
  for (const topic of topics) expect(topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
});

it('the schedule cooldown stops a repeat and sends nothing twice', async () => {
  const id = await timeOff();
  const other = await timeOff();
  for (const ref of [id, id, other])
    await run(await notification(ref, actors.owner, 'time_off_requested'));
  expect(calls.map((call) => JSON.parse(call.payload).id)).toEqual([id, other]);
});

describe('privacy off', () => {
  beforeAll(async () => {
    await withTenant(t.tenantId, (tx) =>
      updateTenantProfile(tx, t.tenantId, { pushPrivacy: false }),
    );
  });
  afterAll(async () => {
    await withTenant(t.tenantId, (tx) =>
      updateTenantProfile(tx, t.tenantId, { pushPrivacy: true }),
    );
  });

  it.each([
    ['time_off_requested', 'Có yêu cầu nghỉ chờ duyệt'],
    ['shift_changed', 'Ca làm của bạn có thay đổi'],
    ['appointments_affected', 'Có lịch hẹn cần xử lý do đổi ca hoặc nghỉ'],
  ] as const)(
    '%s carries fixed copy and no names, reasons, phones or user ids',
    async (kind, body) => {
      const ref = kind === 'time_off_requested' ? await timeOff() : t.q1;
      const actor = await staffWithDevice(t, [{ role: 'owner', loc: 'chain' }]); // fresh: own cooldown
      await run(await notification(ref, actor, kind));
      expect(calls).toHaveLength(1);
      expect(JSON.parse(calls[0]!.payload)).toEqual({ v: 1, kind, id: ref, title: 'spamkt', body });
      expect(calls[0]!.payload).not.toContain(actors.performer.userId);
      expect(calls[0]!.payload).not.toContain(actor.userId);
    },
  );
});
