// S3-15c (US-PUSH-05; brainstorm §3.5; invariants 1, 7): the atomic cooldown + per-user cap claim
// and the per-tenant daily metric counters on the Compose Valkey. Fresh tenant/user/conversation
// UUIDs per test; every key a test touches is deleted after it (no KEYS, no FLUSH).
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  claimPush,
  PUSH_GROUPS,
  PUSH_METRICS,
  pushGroupOf,
  recordPushMetric,
} from '../../src/modules/push/push-limits.js';
import type { ApiPushDeliveryConfig } from '../../src/platform/config/config.module.js';
import { startRedisFaultProxy } from '../support/redis-fault-proxy.js';

const connection = {
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
};
const redis = new Redis(connection);
redis.on('error', () => {
  /* Awaited commands report failures. */
});
const touched = new Set<string>();
afterEach(async () => {
  const keys = [...touched];
  touched.clear();
  if (keys.length) await redis.del(...keys);
});
afterAll(() => redis.disconnect());

const LIMITS: ApiPushDeliveryConfig = {
  enabled: true,
  userCap: 3,
  userWindowS: 240,
  cooldownS: 60,
};
type Group = (typeof PUSH_GROUPS)[number];
const cdKey = (t: string, u: string, c: string, g: Group) => `spamkt:push:cd:${t}:${u}:${c}:${g}`;
const capKey = (t: string, u: string) => `spamkt:push:cap:${t}:${u}`;
function who(tenantId = uuidv7(), userId = uuidv7()) {
  touched.add(capKey(tenantId, userId));
  return {
    tenantId,
    userId,
    claim(conversationId: string, group: Group = 'chat', limits = LIMITS) {
      for (const g of PUSH_GROUPS) touched.add(cdKey(tenantId, userId, conversationId, g));
      return claimPush(redis, { tenantId, userId, conversationId, group }, limits);
    },
  };
}

describe('pushGroupOf', () => {
  it('maps message and queue to chat, the rest to themselves', () => {
    expect(PUSH_GROUPS).toEqual([
      'chat',
      'mention',
      'assigned',
      'sla',
      'appointment',
      'time_off_requested',
      'time_off_decided',
      'shift_changed',
      'appointments_affected',
      'campaign_pending_approval',
      'campaign_decided',
      'campaign_auto_paused',
      'campaign_ending',
      'campaign_ended',
      'inventory_alert',
    ]);
    expect(
      ['message', 'queue', 'mention', 'assigned', 'sla'].map((k) => pushGroupOf(k as never)),
    ).toEqual(['chat', 'chat', 'mention', 'assigned', 'sla']);
    expect(
      (
        [
          'appointment_pending',
          'appointment_pending_overdue',
          'appointment_assigned',
          'appointment_proposal_failed',
        ] as const
      ).map((kind) => pushGroupOf(kind)),
    ).toEqual(['appointment', 'appointment', 'appointment', 'appointment']);
    expect(
      (
        [
          'time_off_requested',
          'time_off_decided',
          'shift_changed',
          'appointments_affected',
        ] as const
      ).map((kind) => pushGroupOf(kind)),
    ).toEqual(['time_off_requested', 'time_off_decided', 'shift_changed', 'appointments_affected']);
    expect(pushGroupOf('inventory_alert')).toBe('inventory_alert');
  });
});

describe('claimPush', () => {
  it('cooldown per (user, conversation, group), then the per-user cap', async () => {
    const u = who();
    const c1 = uuidv7();
    expect(await u.claim(c1)).toBe('ok');
    expect(await u.claim(c1)).toBe('cooldown');
    expect(await u.claim(c1, 'mention')).toBe('ok');
    expect(await u.claim(uuidv7())).toBe('ok'); // 3 = cap
    const c4 = uuidv7();
    expect(await u.claim(c4)).toBe('capped');
    expect(await redis.exists(cdKey(u.tenantId, u.userId, c4, 'chat'))).toBe(0);
    expect(await redis.get(capKey(u.tenantId, u.userId))).toBe('3');
  });

  it('cap 0 is capped without touching Redis', async () => {
    const u = who();
    const c = uuidv7();
    expect(await u.claim(c, 'chat', { ...LIMITS, userCap: 0 })).toBe('capped');
    expect(
      await redis.exists(cdKey(u.tenantId, u.userId, c, 'chat'), capKey(u.tenantId, u.userId)),
    ).toBe(0);
  });

  it('sets the cooldown and window TTLs, the window never extended', async () => {
    const u = who();
    const c = uuidv7();
    expect(await u.claim(c)).toBe('ok');
    const cd = await redis.pttl(cdKey(u.tenantId, u.userId, c, 'chat'));
    expect(cd).toBeGreaterThan(LIMITS.cooldownS * 1000 - 5_000);
    expect(cd).toBeLessThanOrEqual(LIMITS.cooldownS * 1000);
    const cap = await redis.pttl(capKey(u.tenantId, u.userId));
    expect(cap).toBeGreaterThan(LIMITS.userWindowS * 1000 - 5_000);
    expect(cap).toBeLessThanOrEqual(LIMITS.userWindowS * 1000);
    await redis.pexpire(capKey(u.tenantId, u.userId), 100_000);
    expect(await u.claim(uuidv7())).toBe('ok');
    expect(await redis.pttl(capKey(u.tenantId, u.userId))).toBeLessThanOrEqual(100_000);
    expect(await redis.get(capKey(u.tenantId, u.userId))).toBe('2');
  });

  it('20 concurrent claims of one (user, conversation, group): exactly one ok', async () => {
    const u = who();
    const c = uuidv7();
    const results = await Promise.all(Array.from({ length: 20 }, () => u.claim(c)));
    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r === 'cooldown')).toHaveLength(19);
    expect(await redis.get(capKey(u.tenantId, u.userId))).toBe('1');
  });

  it('keys carry the tenant: another tenant with the same user and conversation is independent', async () => {
    const userId = uuidv7();
    const c = uuidv7();
    const a = who(uuidv7(), userId);
    const b = who(uuidv7(), userId);
    expect(await a.claim(c)).toBe('ok');
    expect(await b.claim(c)).toBe('ok');
    expect(await a.claim(c)).toBe('cooldown');
  });

  it('lowercases ids and refuses non-UUIDs or unknown groups with a RangeError', async () => {
    const t = uuidv7();
    const u = uuidv7();
    const c = uuidv7();
    touched.add(capKey(t, u)).add(cdKey(t, u, c, 'chat'));
    const upper = {
      tenantId: t.toUpperCase(),
      userId: u.toUpperCase(),
      conversationId: c.toUpperCase(),
    };
    expect(await claimPush(redis, { ...upper, group: 'chat' }, LIMITS)).toBe('ok');
    expect(await redis.exists(cdKey(t, u, c, 'chat'))).toBe(1);
    for (const bad of [
      { tenantId: 'x', userId: u, conversationId: c, group: 'chat' },
      { tenantId: t, userId: `${u}:*`, conversationId: c, group: 'chat' },
      { tenantId: t, userId: u, conversationId: 'x', group: 'chat' },
      { tenantId: t, userId: u, conversationId: c, group: 'other' },
    ]) {
      await expect(claimPush(redis, bad as never, LIMITS)).rejects.toBeInstanceOf(RangeError);
    }
  });

  it('throws when Redis fails (the caller does not send: fail closed)', async () => {
    const proxy = await startRedisFaultProxy();
    const broken = new Redis({
      ...connection,
      host: '127.0.0.1',
      port: proxy.port,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    broken.on('error', () => undefined);
    try {
      if (broken.status !== 'ready')
        await new Promise<void>((resolve) => broken.once('ready', () => resolve()));
      await broken.ping();
      await proxy.close();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await expect(
        claimPush(
          broken,
          { tenantId: uuidv7(), userId: uuidv7(), conversationId: uuidv7(), group: 'chat' },
          LIMITS,
        ),
      ).rejects.toThrow();
    } finally {
      broken.disconnect();
    }
  });
});

describe('recordPushMetric', () => {
  it('counts per tenant and UTC day for 40 days', async () => {
    const t = uuidv7();
    const key = `spamkt:push:metric:${t}:2026-11-11`;
    touched.add(key);
    const at = new Date('2026-11-11T23:30:00Z'); // already the 12th in Asia/Ho_Chi_Minh
    await recordPushMetric(redis, t, 'sent', at);
    await recordPushMetric(redis, t, 'sent', at, 2);
    await recordPushMetric(redis, t.toUpperCase(), 'skipped_cap', at);
    expect(await redis.hgetall(key)).toEqual({ sent: '3', skipped_cap: '1' });
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(40 * 86_400 - 60);
    expect(ttl).toBeLessThanOrEqual(40 * 86_400);
    expect(PUSH_METRICS).toEqual(['sent', 'failed', 'skipped_cooldown', 'skipped_cap', 'opened']);
  });
  it('refuses an unknown field, a bad tenant or a bad count', async () => {
    const t = uuidv7();
    // @ts-expect-error not a push metric
    await expect(recordPushMetric(redis, t, 'endpoint')).rejects.toBeInstanceOf(RangeError);
    await expect(recordPushMetric(redis, 'x', 'sent')).rejects.toBeInstanceOf(RangeError);
    await expect(recordPushMetric(redis, t, 'sent', new Date(), 0)).rejects.toBeInstanceOf(
      RangeError,
    );
    expect(
      await redis.exists(`spamkt:push:metric:${t}:${new Date().toISOString().slice(0, 10)}`),
    ).toBe(0);
  });
});
