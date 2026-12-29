// S4-11c: real tenant RLS, permissions, sessions and Redis; only push transport is fake.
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
import type { AppointmentPushKind } from '../../src/modules/push/push-payload.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { addThread, pushCrypto, pushTenant, staffWithDevice } from '../support/push-world.js';
import { config } from '../support/session-http.js';

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const permissions = new PermissionsService(new PermissionCache(redis));
const calls: { endpoint: string; payload: string }[] = [];
const deps: PushDeliveryDeps = {
  config: {
    push: {
      publicKey: 'synthetic-appointment-public-key',
      subject: 'mailto:synthetic@spamkt.vn',
      privateKey: () => 'synthetic-appointment-private-key',
    },
    pushDelivery: { enabled: true, userCap: 100, userWindowS: 3600, cooldownS: 60 },
  },
  permissions,
  crypto: pushCrypto,
  redis,
  logger: createLogger('debug', { write: () => undefined }),
  transport: async (subscription, payload) => {
    calls.push({ endpoint: subscription.endpoint, payload });
    return { statusCode: 201 };
  },
};
const runner = createPushDeliveryHandlers(deps)['push.notify']![1] as JobRunner;
const tenants: string[] = [];
let t: Awaited<ReturnType<typeof pushTenant>>;
let foreign: Awaited<ReturnType<typeof pushTenant>>;
type Actor = Awaited<ReturnType<typeof staffWithDevice>>;
let actors: Record<
  'owner' | 'managerA' | 'managerB' | 'sale' | 'performer' | 'oldPerformer' | 'foreign',
  Actor
>;
let customerId: string;
const serviceId = uuid();
let sequence = 0;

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
    // A former performer who retains branch visibility must still lose assigned pushes.
    oldPerformer: await staffWithDevice(t, [{ role: 'manager', loc: 'q1' }]),
    foreign: await staffWithDevice(foreign, [{ role: 'owner', loc: 'chain' }]),
  };
  ({ customerId } = await addThread(t, {
    name: 'Private Lan 0912345678',
    sales: [actors.sale.userId],
  }));
  for (const tenant of [t, foreign])
    await withTenant(tenant.tenantId, (tx) =>
      updateTenantProfile(tx, tenant.tenantId, { pushPrivacy: true }),
    );
  await withTenant(t.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes)
      VALUES (${serviceId},${t.tenantId},'Private service',30)`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${t.tenantId},${t.q1},${serviceId})`);
    for (const actor of [actors.performer, actors.oldPerformer])
      await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
        VALUES (${t.tenantId},${t.q1},${actor.userId})`);
  });
}, 120_000);
beforeEach(() => {
  calls.length = 0;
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

async function appointment(status = 'pending', past = false, performer = actors.performer.userId) {
  const id = uuid();
  const minutes = past ? -120 : 60 + ++sequence * 60;
  // appointments_proposal_required/complete: 'proposed' rows need all three proposal columns,
  // other statuses need all three NULL; appointments_proposal_order needs start < end.
  const proposal =
    status === 'proposed'
      ? {
          startsAt: sql`now()+make_interval(mins => ${minutes})`,
          endsAt: sql`now()+make_interval(mins => ${minutes + 30})`,
          expiresAt: sql`now()+make_interval(mins => ${minutes + 120})`,
        }
      : { startsAt: sql`NULL`, endsAt: sql`NULL`, expiresAt: sql`NULL` };
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO appointments
    (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,
      starts_at,ends_at,blocked_until,proposed_starts_at,proposed_ends_at,proposed_expires_at)
    VALUES (${id},${t.tenantId},${customerId},${t.q1},${serviceId},${performer},${status},'staff',
      ${actors.owner.userId},now()+make_interval(mins => ${minutes}),
      now()+make_interval(mins => ${minutes + 30}),now()+make_interval(mins => ${minutes + 35}),
      ${proposal.startsAt},${proposal.endsAt},${proposal.expiresAt})`),
  );
  return id;
}
async function notification(
  id: string,
  actor: Actor,
  kind: AppointmentPushKind,
  tenantId = t.tenantId,
) {
  const notificationId = uuid();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO notifications
    (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
    VALUES (${notificationId},${tenantId},${actor.userId},${kind},NULL,${id},${`fixture:${notificationId}`})`),
  );
  return notificationId;
}
function expectPrivate(id: string, kind: AppointmentPushKind) {
  for (const call of calls)
    expect(JSON.parse(call.payload)).toEqual({
      v: 1,
      kind,
      id,
      title: 'spamkt',
      body: 'Bạn có thông báo mới',
    });
}

const APPROVAL_MATRIX = [
  'appointment_pending',
  'appointment_pending_overdue',
  'appointment_proposal_failed',
] as const;
it.each(APPROVAL_MATRIX)(
  '%s reaches only owner and manager A in the recipient matrix',
  async (kind) => {
    const id = await appointment(kind === 'appointment_proposal_failed' ? 'proposed' : 'pending');
    for (const key of ['owner', 'managerA', 'managerB', 'sale', 'performer'] as const)
      await run(await notification(id, actors[key], kind));
    // A foreign notification row pointing at this appointment cannot leave its own tenant.
    await run(await notification(id, actors.foreign, kind, foreign.tenantId), foreign.tenantId);
    expect(calls.map((call) => call.endpoint).sort()).toEqual(
      [actors.owner.device.endpoint, actors.managerA.device.endpoint].sort(),
    );
    expect(calls.some((call) => call.endpoint === actors.foreign.device.endpoint)).toBe(false);
    expectPrivate(id, kind);
  },
);

it('assigned reaches only the current performer, including after reassignment', async () => {
  const id = await appointment('confirmed', false, actors.oldPerformer.userId);
  const old = await notification(id, actors.oldPerformer, 'appointment_assigned');
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`UPDATE appointments
    SET performer_user_id=${actors.performer.userId} WHERE id=${id}`),
  );
  for (const key of ['owner', 'managerA', 'performer'] as const)
    await run(await notification(id, actors[key], 'appointment_assigned'));
  await run(old);
  expect(calls.map((call) => call.endpoint)).toEqual([actors.performer.device.endpoint]);
  expectPrivate(id, 'appointment_assigned');
});

it('overdue after the start time reaches nobody', async () => {
  const id = await appointment('pending', true);
  for (const key of ['owner', 'managerA', 'managerB', 'sale', 'performer'] as const)
    await run(await notification(id, actors[key], 'appointment_pending_overdue'));
  expect(calls).toEqual([]);
});

it('rechecks permissions revoked between notification insertion and delivery', async () => {
  const actor = await staffWithDevice(t, [{ role: 'manager', loc: 'q1' }]);
  const id = await appointment();
  const n = await notification(id, actor, 'appointment_pending');
  // Warm the real cache before revocation; revision invalidation must apply to delivery.
  expect(await permissions.effectivePermissions(t.tenantId, actor.userId)).toBeDefined();
  await withTenant(t.tenantId, async (tx) => {
    await lockRbacRevision(tx);
    await tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id=${actor.userId}`);
  });
  await run(n);
  expect(calls).toEqual([]);
});

it.each(['disabled', 'quiet'] as const)(
  '%s push settings suppress appointment delivery',
  async (mode) => {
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
    const id = await appointment();
    const notificationId = await notification(id, actor, 'appointment_pending');
    const quietDeps: PushDeliveryDeps = { ...deps, now: () => now };
    const quietRunner = createPushDeliveryHandlers(quietDeps)['push.notify']![1] as JobRunner;
    await quietRunner.run({ notificationId }, job(t.tenantId));
    expect(calls).toEqual([]);
    await withTenant(t.tenantId, (tx) =>
      tx.execute(sql`UPDATE user_notification_settings
    SET push_enabled=true,quiet_enabled=false WHERE user_id=${actor.userId}`),
    );
    await run(notificationId);
    expect(calls.map((call) => call.endpoint)).toEqual([actor.device.endpoint]);
    expectPrivate(id, 'appointment_pending');
  },
);

it('cooldown suppresses a repeat for X but does not block appointment Y', async () => {
  const x = await appointment();
  const y = await appointment();
  for (const id of [x, x, y])
    await run(await notification(id, actors.owner, 'appointment_pending'));
  expect(calls.map((call) => JSON.parse(call.payload).id)).toEqual([x, y]);
  expect(calls.map((call) => call.endpoint)).toEqual([
    actors.owner.device.endpoint,
    actors.owner.device.endpoint,
  ]);
});

describe('privacy off (invariant 2)', () => {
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

  it('withholds the name from a recipient without customer.view', async () => {
    // The performer sees the appointment (own) but is not an assignee of its customer.
    const id = await appointment('confirmed', false, actors.performer.userId);
    await run(await notification(id, actors.performer, 'appointment_assigned'));
    expect(calls.map((call) => call.endpoint)).toEqual([actors.performer.device.endpoint]);
    const payload = JSON.parse(calls[0]!.payload) as Record<string, string>;
    expect(payload).toMatchObject({
      title: 'spamkt',
      body: 'Bạn được giao một lịch hẹn',
    });
    expect(calls[0]!.payload).not.toContain('Lan');
    expect(calls[0]!.payload).not.toContain('0912345678');
  });

  it('shows the named customer to a recipient whose customer.view covers them', async () => {
    // S35-01e: the customer code is for staff lists only; a push title never carries it.
    await withTenant(t.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers SET customer_code='KHLEAK01' WHERE id=${customerId}`),
    );
    const id = await appointment('pending');
    await run(await notification(id, actors.owner, 'appointment_pending'));
    expect(calls.map((call) => call.endpoint)).toEqual([actors.owner.device.endpoint]);
    const payload = JSON.parse(calls[0]!.payload) as Record<string, string>;
    expect(payload.title).toContain('Lan');
    expect(payload.title).not.toContain('0912345678');
    expect(payload.title).toContain('09xx xxx 678');
    expect(payload.body).toBe('Có lịch hẹn chờ duyệt');
    expect(calls[0]!.payload).not.toContain('KHLEAK01');
  });
});
