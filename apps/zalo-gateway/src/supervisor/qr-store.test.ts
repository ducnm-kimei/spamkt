// Real Redis in tools, synthetic QR only; every key belongs to a random account and is removed.
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { zaloQrKey } from '@spamkt/shared';
import { connectRedis } from '../stream.js';
import { MAX_QR_TTL_MS } from '../session/ipc.js';
import { QrStore } from './qr-store.js';

const {
  REDIS_HOST = 'redis',
  REDIS_PORT = '6379',
  REDIS_DB = '0',
  REDIS_PASSWORD = '',
} = process.env;
const auth = REDIS_PASSWORD ? `:${encodeURIComponent(REDIS_PASSWORD)}@` : '';
let redis: Redis;
const scopes: { tenantId: string; channelAccountId: string }[] = [];
const scope = () => {
  const value = { tenantId: randomUUID(), channelAccountId: randomUUID() };
  scopes.push(value);
  return value;
};
const image = 'iVBORw0KGgoAAAANSUhEUg==';
beforeAll(async () => {
  redis = await connectRedis(`redis://${auth}${REDIS_HOST}:${REDIS_PORT}/${REDIS_DB}`);
});
afterAll(async () => {
  if (!redis) return;
  for (const s of scopes) await redis.del(zaloQrKey(s.channelAccountId));
  redis.disconnect();
});
describe('QrStore', () => {
  it('stores a scoped JSON value, caps TTL by both remaining expiry and the IPC maximum, then deletes', async () => {
    const s = scope(),
      store = new QrStore(redis);
    for (const remaining of [60_000, MAX_QR_TTL_MS * 2]) {
      const expiresAt = new Date(Date.now() + remaining).toISOString();
      await store.put(s, { image, expiresAt });
      expect(JSON.parse((await redis.get(zaloQrKey(s.channelAccountId)))!)).toEqual({
        tenantId: s.tenantId,
        image,
        expiresAt,
      });
      const ttl = await redis.pttl(zaloQrKey(s.channelAccountId));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(Date.parse(expiresAt) - Date.now() + 10);
      expect(ttl).toBeLessThanOrEqual(MAX_QR_TTL_MS);
    }
    await store.clear(s);
    expect(await redis.get(zaloQrKey(s.channelAccountId))).toBeNull();
  });
  it('expires a short lived QR and writes nothing for a past expiry', async () => {
    const s = scope(),
      store = new QrStore(redis);
    await store.put(s, { image, expiresAt: new Date(Date.now() + 300).toISOString() });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await redis.get(zaloQrKey(s.channelAccountId))).toBeNull();
    await store.put(s, { image, expiresAt: new Date(Date.now() - 1).toISOString() });
    expect(await redis.get(zaloQrKey(s.channelAccountId))).toBeNull();
  });
});

it('keeps fake-login secrets out of Redis and deletes the QR on connected', async () => {
  const { Supervisor } = await import('./supervisor.js');
  const { createGatewayLogger } = await import('../logger.js');
  const { EventEmitter } = await import('node:events');
  const s = scope();
  const secrets = {
    cookie: [{ key: 'cookie', value: `COOKIE-${randomUUID()}` }],
    imei: `IMEI-${randomUUID()}`,
    userAgent: `UA-${randomUUID()}`,
  };
  let child: InstanceType<typeof EventEmitter>;
  const saved: unknown[] = [];
  const supervisor = new Supervisor({
    accounts: [{ ...s, kind: 'zalo_personal' }],
    qr: new QrStore(redis),
    credentials: {
      load: async () => null,
      save: async (_scope, value) => {
        saved.push(value);
      },
    },
    quota: {
      load: async () => ({ ok: true, snapshot: null, terminal: null }),
      reserve: async () => ({ outcome: 'recorded', overCeiling: false }),
      markTerminal: async () => undefined,
    },
    log: createGatewayLogger('silent'),
    fork: () =>
      Object.assign((child = new EventEmitter()), {
        connected: true,
        send: (_message: unknown, callback: (error: Error | null) => void) => {
          callback(null);
          return true;
        },
        kill: () => true,
      }),
  });
  const { eventually } = await import('@spamkt/shared/testing/eventually');
  supervisor.start();
  await eventually(() => expect(child).toBeDefined());
  child!.emit('message', {
    type: 'credentials',
    ...s,
    credentials: secrets,
    selfUid: 'test-self',
    displayName: null,
  });
  child!.emit('message', {
    type: 'qr',
    ...s,
    image,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await eventually(async () =>
    expect(await redis.get(zaloQrKey(s.channelAccountId))).not.toBeNull(),
  );
  expect(saved).toEqual([secrets]);
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', '*', 'COUNT', 1000);
    cursor = next;
    for (const key of keys) {
      // Inspect decoded values: Redis DUMP can compress bytes and hide a plaintext sentinel.
      const type = await redis.type(key);
      const value =
        type === 'string'
          ? await redis.get(key)
          : type === 'stream'
            ? await redis.xrange(key, '-', '+')
            : type === 'hash'
              ? await redis.hgetall(key)
              : type === 'list'
                ? await redis.lrange(key, 0, -1)
                : type === 'set'
                  ? await redis.smembers(key)
                  : type === 'zset'
                    ? await redis.zrange(key, '0', '-1', 'WITHSCORES')
                    : null;
      const text = JSON.stringify(value);
      for (const secret of [secrets.cookie[0]!.value, secrets.imei, secrets.userAgent])
        expect(text).not.toContain(secret);
    }
  } while (cursor !== '0');
  child!.emit('message', {
    type: 'status',
    ...s,
    status: {
      ...s,
      state: 'connected',
      reason: null,
      closeCode: null,
      lastProbeAt: null,
      at: new Date().toISOString(),
    },
  });
  await eventually(async () => expect(await redis.get(zaloQrKey(s.channelAccountId))).toBeNull());
  child!.emit('disconnect');
  child!.emit('exit', 0);
  await supervisor.stop();
});
