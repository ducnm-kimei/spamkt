// S3-15d1 (US-PUSH-03…07; brainstorm §3.6, §4; invariants 1, 2, 7, 10): the push.deliver runner,
// driven through jobProcessor with hand-built jobs (media-download.job.test.ts pattern), over the
// Compose Postgres (spa_app, RLS) and Valkey; a real PermissionsService; a fake transport that
// records (endpoint, payload, options): no push service is ever contacted; synthetic VAPID keys.
// A fresh provisioned tenant per test; assertions only on the tenant's own devices and keys.
import { createECDH } from 'node:crypto';
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createPushDeliveryHandlers,
  PUSH_MAX_AGE_S,
  type PushDeliveryDeps,
} from '../../src/modules/push/push-delivery.js';
import type { PushTransport } from '../../src/modules/push/push-transport.js';
import { writePresence } from '../../src/modules/realtime/presence.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import {
  type ApiPushConfig,
  type ApiPushDeliveryConfig,
  redisOptions,
} from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createJobLogger, jobProcessor, type JobRunner } from '../../src/platform/queue/index.js';
import { addRoleWithGrants, type TenantWorld } from '../support/permission-world.js';
import {
  addDevice,
  addInbound,
  addThread,
  pushCrypto,
  type Device,
  member,
  type PushTenant,
  pushTenant,
  secrets,
  staffWithDevice,
} from '../support/push-world.js';
import { startRedisFaultProxy } from '../support/redis-fault-proxy.js';
import { config } from '../support/session-http.js';

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const permissions = new PermissionsService(new PermissionCache(redis));
const lines: string[] = [];
const sink = { write: (line: string) => void lines.push(line) };
const logger = createLogger('debug', sink);
const jobLogger = createJobLogger('debug', sink);

const point = () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return ecdh.getPublicKey().toString('base64url');
};
const PRIVATE_KEY = 'synthetic-vapid-private-key-s315d1';
const PUSH: ApiPushConfig = {
  publicKey: point(),
  subject: 'mailto:synthetic@spamkt.vn',
  privateKey: () => PRIVATE_KEY,
};
const LIMITS: ApiPushDeliveryConfig = {
  enabled: true,
  userCap: 10,
  userWindowS: 240,
  cooldownS: 60,
};
const NAME = 'Nguyễn Thị Lan 0901234567';
const TEXT = 'Noi dung bi mat cua khach 0907654321';

interface Call {
  readonly endpoint: string;
  readonly payload: string;
  readonly options: Record<string, unknown>;
}
const calls: Call[] = [];
let answer: (endpoint: string) => Promise<unknown> = async () => ({ statusCode: 201 });
const transport: PushTransport = async (subscription, payload, options) => {
  calls.push({ endpoint: subscription.endpoint, payload, options: { ...options } });
  return answer(subscription.endpoint);
};
const tenants: string[] = [];
beforeEach(() => {
  calls.length = 0;
  answer = async () => ({ statusCode: 201 });
});
afterAll(async () => {
  for (const tenantId of tenants) {
    const keys = await scan(`spamkt:push:*${tenantId}*`);
    if (keys.length > 0) await redis.del(...keys);
  }
  redis.disconnect();
  await closeDatabase();
});

async function scan(match: string): Promise<string[]> {
  const found: string[] = [];
  for await (const batch of redis.scanStream({ match, count: 1000 })) found.push(...batch);
  return found;
}
async function world(label: string): Promise<PushTenant> {
  const t = await pushTenant(label);
  tenants.push(t.tenantId);
  return t;
}
function depsOf(
  push: ApiPushConfig | undefined = PUSH,
  pushDelivery: ApiPushDeliveryConfig = LIMITS,
  extra: Partial<PushDeliveryDeps> = {},
): PushDeliveryDeps {
  return {
    config: { push, pushDelivery },
    permissions,
    crypto: pushCrypto,
    redis,
    logger,
    transport,
    ...extra,
  };
}
const envelope = (tenantId: string, messageId: string) => ({
  data: {
    tenantId,
    jobId: uuidv7(),
    type: 'push.deliver',
    version: 1,
    data: { messageId },
  },
  attemptsMade: 0,
  opts: { attempts: 8 },
  timestamp: Date.now(),
  moveToDelayed: async () => undefined,
});
const run = (t: { tenantId: string }, messageId: string, deps = depsOf()) =>
  jobProcessor(
    'push',
    createPushDeliveryHandlers(deps),
    jobLogger,
  )(envelope(t.tenantId, messageId));
const sentTo = (device: Device) => calls.filter((c) => c.endpoint === device.endpoint).length;
const kinds = () => calls.map((c) => (JSON.parse(c.payload) as { kind: string }).kind);
const capKey = (t: string, u: string) => `spamkt:push:cap:${t}:${u}`;
const metric = async (t: string, field: string) =>
  Number(
    (await redis.hget(`spamkt:push:metric:${t}:${new Date().toISOString().slice(0, 10)}`, field)) ??
      0,
  );
/** A world copy whose `custom` role is `roleId` (staffWithDevice(..., 'custom') then holds it). */
const holding = (t: TenantWorld, roleId: string): TenantWorld => ({
  ...t,
  roleIds: { ...t.roleIds, custom: roleId },
});
async function noClaim(t: string, u: string) {
  expect(await scan(`spamkt:push:cd:${t}:${u}:*`)).toEqual([]);
  expect(await redis.exists(capKey(t, u))).toBe(0);
}
const hhmm = (minutes: number) => {
  const m = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
async function settings(
  t: TenantWorld,
  userId: string,
  s: { push?: boolean; kinds?: string[]; quietNow?: boolean },
) {
  const now = new Date();
  const vn = ((now.getUTCHours() + 7) % 24) * 60 + now.getUTCMinutes();
  const [start, end] = s.quietNow ? [hhmm(vn - 60), hhmm(vn + 60)] : [null, null];
  const kindList = sql`ARRAY[${sql.join(
    (s.kinds ?? []).map((k) => sql`${k}`),
    sql`, `,
  )}]::text[]`;
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO user_notification_settings (tenant_id, user_id, push_enabled,
        kinds_disabled, quiet_enabled, quiet_start, quiet_end, quiet_mode)
      VALUES (${t.tenantId}, ${userId}, ${s.push ?? true}, ${kindList}, ${s.quietNow ?? false},
        ${start}::time, ${end}::time, 'custom')`),
  );
}
const subscriptionRow = (t: TenantWorld, id: string) =>
  withTenant(t.tenantId, async (tx) => {
    const r = await tx.execute(sql`SELECT failure_count AS "failureCount",
      last_success_at AS "lastSuccessAt" FROM push_subscriptions WHERE id = ${id}`);
    return r.rows[0] as { failureCount: number; lastSuccessAt: unknown } | undefined;
  });

describe('push.deliver recipients (T1, T2: the API scope at send time)', () => {
  it('reaches exactly the users who may see the conversation, and loses them with their access', async () => {
    const t = await world('t1');
    const s = await staffWithDevice(t, [{ loc: 'q1', role: 'sale' }]);
    const s2 = await staffWithDevice(t, [{ loc: 'q1', role: 'sale' }]);
    const m = await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
    const m2 = await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
    const m3 = await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
    const other = await member(t, [{ loc: 'q1', role: 'sale' }]); // keeps threads assigned
    const round = async (sales: string[]) => {
      const { conversationId, customerId } = await addThread(t, { sales });
      return { customerId, go: async () => run(t, await addInbound(t, conversationId)) };
    };
    const got = () => [s, s2, m, m2, m3].map((x) => sentTo(x.device));

    await (await round([s.userId])).go();
    expect(got()).toEqual([1, 0, 1, 1, 1]);
    expect(new Set(kinds())).toEqual(new Set(['message']));

    // (a) S is no longer an assignee (another Sale is: the thread stays out of the queue).
    calls.length = 0;
    const a = await round([s.userId, other.userId]);
    await withTenant(t.tenantId, (tx) =>
      tx.execute(sql`DELETE FROM customer_assignees
        WHERE customer_id = ${a.customerId} AND user_id = ${s.userId}`),
    );
    await a.go();
    expect(got()).toEqual([0, 0, 1, 1, 1]);

    // (b) M's role no longer grants chat.view.
    calls.length = 0;
    const noChat = await addRoleWithGrants(t, [{ permission: 'customer.view', scope: 'assigned' }]);
    await withTenant(t.tenantId, (tx) =>
      tx.execute(sql`UPDATE user_branch_roles SET role_id = ${noChat} WHERE user_id = ${m.userId}`),
    );
    await (await round([s.userId])).go();
    expect(got()).toEqual([1, 0, 0, 1, 1]);

    // (c) M2 is disabled.
    calls.length = 0;
    await withTenant(t.tenantId, (tx) =>
      tx.execute(sql`UPDATE users SET status = 'disabled', disabled_at = now()
        WHERE id = ${m2.userId}`),
    );
    await (await round([s.userId])).go();
    expect(got()).toEqual([1, 0, 0, 0, 1]);

    // (d) S's session is revoked (its device row is left in place on purpose).
    calls.length = 0;
    await withTenant(t.tenantId, (tx) =>
      tx.execute(sql`UPDATE user_sessions SET revoked_at = now(), revoke_reason = 'manager'
        WHERE id = ${s.sid}`),
    );
    await (await round([s.userId])).go();
    expect(got()).toEqual([0, 0, 0, 0, 1]);
  });

  it('sends a queue push only to users whose access covers the unassigned thread', async () => {
    const t = await world('t2');
    const viewOnly = await addRoleWithGrants(t, [
      { permission: 'chat.view', scope: 'assigned' },
      { permission: 'chat.send', scope: 'assigned' },
    ]);
    const assignOnly = await addRoleWithGrants(t, [{ permission: 'chat.assign', scope: 'branch' }]);
    const saleNoQueue = await staffWithDevice(holding(t, viewOnly), [
      { loc: 'q1', role: 'custom' },
    ]);
    const manager = await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
    const saleQ3 = await staffWithDevice(t, [{ loc: 'q3', role: 'sale' }]);
    const assigner = await staffWithDevice(holding(t, assignOnly), [{ loc: 'q1', role: 'custom' }]);
    const { conversationId } = await addThread(t);

    await run(t, await addInbound(t, conversationId));

    expect([saleNoQueue, manager, saleQ3, assigner].map((x) => sentTo(x.device))).toEqual([
      0, 1, 0, 0,
    ]);
    expect(kinds()).toEqual(['queue']);
  });
});

describe('push.deliver gates (T3 age, T5 no claim, T6 kill switch, T8 presence)', () => {
  it(`never sends a message older than ${PUSH_MAX_AGE_S} s and leaves no key`, async () => {
    const t = await world('t3');
    const m = await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
    const old = await addThread(t);
    await run(t, await addInbound(t, old.conversationId, { ageS: PUSH_MAX_AGE_S + 1 }));
    expect(calls).toEqual([]);
    expect(await scan(`spamkt:push:*${t.tenantId}*`)).toEqual([]);

    const fresh = await addThread(t);
    await run(t, await addInbound(t, fresh.conversationId, { ageS: PUSH_MAX_AGE_S - 1 }));
    expect(sentTo(m.device)).toBe(1);
  });

  it('claims nothing for a user it does not send to', async () => {
    const t = await world('t5');
    const q1Manager = [{ loc: 'q1' as const, role: 'manager' as const }];
    const control = await staffWithDevice(t, q1Manager);
    const noDevice = await member(t, q1Manager);
    const revoked = await staffWithDevice(t, q1Manager);
    const off = await staffWithDevice(t, q1Manager);
    const kindOff = await staffWithDevice(t, q1Manager);
    const quiet = await staffWithDevice(t, q1Manager);
    const present = await staffWithDevice(t, q1Manager);
    await withTenant(t.tenantId, (tx) =>
      tx.execute(sql`UPDATE user_sessions SET revoked_at = now(), revoke_reason = 'manager'
        WHERE id = ${revoked.sid}`),
    );
    await settings(t, off.userId, { push: false });
    await settings(t, kindOff.userId, { kinds: ['message'] });
    await settings(t, quiet.userId, { quietNow: true });
    const sale = await member(t, [{ loc: 'q1', role: 'sale' }]); // no device; keeps kind 'message'
    const { conversationId } = await addThread(t, { sales: [sale.userId] });
    await writePresence(redis, {
      tenantId: t.tenantId,
      userId: present.userId,
      socketId: 'socket-present',
      conversationId,
      nowMs: Date.now(),
    });

    await run(t, await addInbound(t, conversationId));

    expect(calls.map((c) => c.endpoint)).toEqual([control.device.endpoint]);
    for (const who of [noDevice, revoked, off, kindOff, quiet, present]) {
      await noClaim(t.tenantId, who.userId);
    }
    expect(await redis.exists(capKey(t.tenantId, control.userId))).toBe(1);
  });

  it.each([
    ['disabled', PUSH, { ...LIMITS, enabled: false }],
    ['a zero cap', PUSH, { ...LIMITS, userCap: 0 }],
    ['no VAPID keys', undefined, LIMITS],
  ] as const)('does nothing at all when push is %s', async (_label, push, limits) => {
    const t = await world('t6');
    await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
    const { conversationId } = await addThread(t);
    const messageId = await addInbound(t, conversationId);
    const untouchable = new Proxy({} as Redis, {
      get: () => {
        throw new Error('redis touched');
      },
    });
    const start = async (deps: PushDeliveryDeps) => {
      let opened = 0;
      const runner = createPushDeliveryHandlers(deps)['push.deliver']![1] as JobRunner;
      await runner.run(
        { messageId },
        {
          tenantId: t.tenantId,
          jobId: uuidv7(),
          inTenant: (fn) => {
            opened++;
            return withTenant(t.tenantId, fn);
          },
          delay: async () => {
            throw new Error('no delay');
          },
          rateLimit: async () => {
            throw new Error('no rate limit');
          },
        },
      );
      return opened;
    };

    expect(
      await start({ ...depsOf(), config: { push, pushDelivery: limits }, redis: untouchable }),
    ).toBe(0);
    expect(calls).toEqual([]);
    // The same fake job does open transactions and send once push is on.
    expect(await start(depsOf())).toBeGreaterThan(0);
    expect(calls).toHaveLength(1);
  });

  it('skips a user only while they have this very conversation open', async () => {
    const t = await world('t8');
    const q1Manager = [{ loc: 'q1' as const, role: 'manager' as const }];
    const [here, elsewhere, expired] = [
      await staffWithDevice(t, q1Manager),
      await staffWithDevice(t, q1Manager),
      await staffWithDevice(t, q1Manager),
    ];
    const { conversationId } = await addThread(t);
    const at = { tenantId: t.tenantId, nowMs: Date.now() };
    await writePresence(redis, { ...at, userId: here.userId, socketId: 's1', conversationId });
    await writePresence(redis, {
      ...at,
      userId: elsewhere.userId,
      socketId: 's2',
      conversationId: uuidv7(),
    });
    await redis.hset(
      `spamkt:push:presence:${t.tenantId}:${expired.userId}`,
      's3',
      `${conversationId}|${Date.now() - 1}`,
    );
    await run(t, await addInbound(t, conversationId));
    expect([here, elsewhere, expired].map((x) => sentTo(x.device))).toEqual([0, 1, 1]);

    // Presence unreadable (Redis pipeline down): fail open, the open conversation still pushes.
    calls.length = 0;
    const next = await addThread(t);
    await writePresence(redis, {
      ...at,
      userId: here.userId,
      socketId: 's1',
      conversationId: next.conversationId,
    });
    const blind = new Proxy(redis, {
      get(target, key) {
        if (key === 'pipeline')
          return () => {
            throw new Error('presence down');
          };
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await run(t, await addInbound(t, next.conversationId), depsOf(PUSH, LIMITS, { redis: blind }));
    expect(sentTo(here.device)).toBe(1);
  });
});

describe('push.deliver storm protection (T4) and Redis failure (T10)', () => {
  it('sends one push per recipient for 20 parallel jobs of one conversation', async () => {
    const t = await world('t4a');
    const a = await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
    const b = await staffWithDevice(t, [{ loc: 'chain', role: 'owner' }]);
    const { conversationId } = await addThread(t);
    const ids = await Promise.all(Array.from({ length: 20 }, () => addInbound(t, conversationId)));
    await Promise.all(ids.map((id) => run(t, id)));
    expect([sentTo(a.device), sentTo(b.device)]).toEqual([1, 1]);
    expect(await metric(t.tenantId, 'skipped_cooldown')).toBeGreaterThanOrEqual(19);
  });

  it('caps a user at userCap pushes per window across conversations', async () => {
    const t = await world('t4b');
    const a = await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
    for (let i = 0; i < 11; i++) {
      const { conversationId } = await addThread(t);
      await run(t, await addInbound(t, conversationId));
    }
    expect(sentTo(a.device)).toBe(10);
    expect(await metric(t.tenantId, 'skipped_cap')).toBe(1);
    expect(await metric(t.tenantId, 'sent')).toBe(10);
  });

  it('still sends to users claimed before a claim error, then throws; the retry sends the rest', async () => {
    const t = await world('t10b');
    const q1Manager = [{ loc: 'q1' as const, role: 'manager' as const }];
    const who = [
      await staffWithDevice(t, q1Manager),
      await staffWithDevice(t, q1Manager),
      await staffWithDevice(t, q1Manager),
    ];
    const { conversationId } = await addThread(t);
    const messageId = await addInbound(t, conversationId);
    let claims = 0;
    const third = new Proxy(redis, {
      get(target, key) {
        if (key === 'eval') {
          return (...args: unknown[]) => {
            if (++claims === 3) return Promise.reject(new Error('limit store down'));
            return Reflect.apply(target.eval, target, args) as Promise<unknown>;
          };
        }
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    await expect(run(t, messageId, depsOf(PUSH, LIMITS, { redis: third }))).rejects.toMatchObject({
      code: 'JOB_HANDLER_FAILED',
    });
    expect(claims).toBe(3);
    expect(new Set(calls.map((c) => c.endpoint)).size).toBe(2);
    expect(calls).toHaveLength(2);
    const first = who.filter((x) => sentTo(x.device) === 1);
    expect(first).toHaveLength(2);

    await run(t, messageId); // the BullMQ retry, Redis healthy again
    expect(who.map((x) => sentTo(x.device))).toEqual([1, 1, 1]);
    expect(calls).toHaveLength(3);
  });

  it('fails closed and throws (BullMQ retries) when the limit store is down', async () => {
    const t = await world('t10');
    await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
    const { conversationId } = await addThread(t);
    const messageId = await addInbound(t, conversationId);
    const proxy = await startRedisFaultProxy();
    const broken = new Redis({
      ...redisOptions(config.redis),
      host: '127.0.0.1',
      port: proxy.port,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    broken.on('error', () => undefined);
    try {
      if (broken.status !== 'ready') await new Promise((resolve) => broken.once('ready', resolve));
      await broken.ping();
      await proxy.close();
      await expect(
        run(t, messageId, depsOf(PUSH, LIMITS, { redis: broken })),
      ).rejects.toMatchObject({ code: 'JOB_HANDLER_FAILED' });
      expect(calls).toEqual([]);
    } finally {
      broken.disconnect();
      await proxy.close();
    }
  });
});

describe('push.deliver payload (T7) and results (T9)', () => {
  it('sends the exact generic payload with privacy on, and only the masked name with it off', async () => {
    const t = await world('t7');
    const m = await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
    const sale = await member(t, [{ loc: 'q1', role: 'sale' }]); // no device: kind 'message'
    const on = await addThread(t, { name: NAME, sales: [sale.userId] });
    await run(t, await addInbound(t, on.conversationId, { text: TEXT }));
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.endpoint).toBe(m.device.endpoint);
    expect(call!.payload).toBe(
      `{"v":1,"kind":"message","id":"${on.conversationId}","title":"spamkt","body":"Bạn có tin nhắn mới"}`,
    );
    expect(call!.options).toEqual({
      TTL: 300,
      urgency: 'high',
      topic: on.conversationId.replaceAll('-', ''),
      timeout: 10_000,
      vapidDetails: { subject: PUSH.subject, publicKey: PUSH.publicKey, privateKey: PRIVATE_KEY },
    });
    expect(call!.options.topic).toMatch(/^[0-9a-f]{32}$/);

    calls.length = 0;
    await withTenant(t.tenantId, (tx) =>
      updateTenantProfile(tx, t.tenantId, { pushPrivacy: false }),
    );
    const off = await addThread(t, { name: '0901234567', sales: [sale.userId] });
    await run(t, await addInbound(t, off.conversationId, { text: TEXT }));
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(calls[0]!.payload) as Record<string, string>;
    expect(Object.keys(payload)).toEqual(['v', 'kind', 'id', 'title', 'body']);
    expect(payload).toMatchObject({
      kind: 'message',
      id: off.conversationId,
      body: 'Tin nhắn mới',
    });
    for (let i = 0; i + 6 <= 10; i++) {
      expect(payload.title).not.toContain('0901234567'.slice(i, i + 6));
    }
    expect(payload.title).not.toBe('spamkt');
    expect(calls[0]!.payload).not.toContain('Noi dung');
  });

  it('records each answer and never throws after the claim', async () => {
    const t = await world('t9');
    const q1Manager = [{ loc: 'q1' as const, role: 'manager' as const }];
    const [gone, renewed, failing, slow, fine] = [
      await staffWithDevice(t, q1Manager),
      await staffWithDevice(t, q1Manager),
      await staffWithDevice(t, q1Manager),
      await staffWithDevice(t, q1Manager),
      await staffWithDevice(t, q1Manager),
    ];
    answer = async (endpoint) => {
      if (endpoint === gone.device.endpoint)
        throw Object.assign(new Error('x'), { statusCode: 410 });
      if (endpoint === renewed.device.endpoint) {
        await withTenant(t.tenantId, (tx) =>
          tx.execute(sql`UPDATE push_subscriptions SET updated_at = clock_timestamp()
            WHERE id = ${renewed.device.id}`),
        );
        throw Object.assign(new Error('x'), { statusCode: 404 });
      }
      if (endpoint === failing.device.endpoint)
        throw Object.assign(new Error('x'), { statusCode: 500 });
      if (endpoint === slow.device.endpoint) throw new Error('ETIMEDOUT');
      return { statusCode: 201 };
    };
    const { conversationId } = await addThread(t);
    await run(t, await addInbound(t, conversationId));

    expect(calls).toHaveLength(5);
    expect(await subscriptionRow(t, gone.device.id)).toBeUndefined();
    expect(await subscriptionRow(t, renewed.device.id)).toBeDefined();
    for (const who of [failing, slow]) {
      expect(await subscriptionRow(t, who.device.id)).toMatchObject({
        failureCount: 1,
        lastSuccessAt: null,
      });
    }
    const ok = await subscriptionRow(t, fine.device.id);
    expect(ok?.failureCount).toBe(0);
    expect(ok?.lastSuccessAt).not.toBeNull();
    expect(await metric(t.tenantId, 'sent')).toBe(1);
    expect(await metric(t.tenantId, 'failed')).toBe(2);
  });

  it('completes the job when the transport throws after the claim (no retry, one call)', async () => {
    const t = await world('t9b');
    await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
    answer = async () => {
      throw new TypeError('transport exploded');
    };
    const { conversationId } = await addThread(t);
    const messageId = await addInbound(t, conversationId);
    await expect(run(t, messageId)).resolves.toBeUndefined();
    await expect(run(t, messageId)).resolves.toBeUndefined(); // a redelivery: cooldown holds
    expect(calls).toHaveLength(1);
  });
});

describe('push.deliver tenant isolation (T11) and log hygiene (T12)', () => {
  it("never reaches another tenant's users nor reads another tenant's message", async () => {
    const a = await world('t11a');
    const b = await world('t11b');
    const inA = await staffWithDevice(a, [{ loc: 'q1', role: 'manager' }]);
    const inB = await staffWithDevice(b, [{ loc: 'chain', role: 'owner' }]);
    const threadA = await addThread(a);
    await run(a, await addInbound(a, threadA.conversationId));
    expect(calls.map((c) => c.endpoint)).toEqual([inA.device.endpoint]);

    calls.length = 0;
    const threadB = await addThread(b);
    const messageOfB = await addInbound(b, threadB.conversationId);
    await run(a, messageOfB);
    expect(calls).toEqual([]);
    expect(sentTo(inB.device)).toBe(0);
    await addDevice(b, inB); // unrelated second device: still never a candidate of tenant A
    await run(a, await addInbound(a, (await addThread(a)).conversationId));
    expect(calls.map((c) => c.endpoint)).toEqual([inA.device.endpoint]);
  });

  it('never logs an endpoint, a key, the VAPID key, a customer name or message text', () => {
    expect(lines.length).toBeGreaterThan(0); // T10 logged its retry
    const text = lines.join('\n');
    for (const secret of [...secrets, PRIVATE_KEY, NAME, 'Nguyễn', TEXT, '0901234567']) {
      expect(text).not.toContain(secret);
    }
  });
});
