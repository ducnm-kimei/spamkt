import { createSecretKey, randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTH_REDIS_OPTIONS } from '../../src/modules/auth/login-limiter.js';
import {
  PortalPublicLimiter,
  PortalPublicLimiterError,
} from '../../src/modules/portal/public/portal-public-limiter.js';
import {
  ConfigError,
  loadApiConfig,
  redisOptions,
} from '../../src/platform/config/config.module.js';
import { startRedisFaultProxy } from '../support/redis-fault-proxy.js';

const env = { ...process.env, NODE_ENV: 'test' };
const config = loadApiConfig(env);
const secret = createSecretKey(randomBytes(32));
describe('portal public configuration', () => {
  it('uses default limits when the environment variable is empty', () => {
    expect(loadApiConfig({ ...env, PORTAL_PUBLIC_RATE_LIMITS: '' }).portalPublicRateLimits).toEqual(
      {
        ip: { max: 120, windowSeconds: 60 },
      },
    );
  });
  it('defaults to 120 requests per minute and accepts a strict override', () => {
    expect(config.portalPublicRateLimits).toEqual({ ip: { max: 120, windowSeconds: 60 } });
    expect(
      loadApiConfig({ ...env, PORTAL_PUBLIC_RATE_LIMITS: '{"ip":{"max":2,"windowSeconds":30}}' })
        .portalPublicRateLimits,
    ).toEqual({ ip: { max: 2, windowSeconds: 30 } });
  });
  it.each([
    '{',
    '{}',
    '{"extra":1}',
    '{"ip":{"max":0,"windowSeconds":60}}',
    '{"ip":{"max":2,"windowSeconds":60,"token":2}}',
  ])('rejects invalid config %s without values', (raw) => {
    expect(() => loadApiConfig({ ...env, PORTAL_PUBLIC_RATE_LIMITS: raw })).toThrow(
      new ConfigError([], ['PORTAL_PUBLIC_RATE_LIMITS']),
    );
  });
});

describe('portal public Redis limiter', () => {
  const redis = new Redis({
    ...redisOptions(config.redis),
    ...AUTH_REDIS_OPTIONS,
    lazyConnect: true,
  });
  const tenants = [uuid(), uuid()];
  const make = (client = redis) =>
    new PortalPublicLimiter(client, secret, { ip: { max: 2, windowSeconds: 60 } });
  beforeAll(async () => {
    await redis.connect();
  });
  afterAll(async () => {
    for (const tenant of tenants) {
      const keys = await redis.keys(`portal:rl:${tenant}:*`);
      if (keys.length) await redis.del(...keys);
    }
    await redis.quit();
  });
  it('limits atomically per tenant and IP, normalizes UUIDs and bounds refused floods', async () => {
    const limiter = make();
    const a = tenants[0]!,
      b = tenants[1]!;
    const ip = '203.0.113.9';
    expect(await limiter.admit(a.toUpperCase(), ip)).toEqual({ ok: true });
    expect(await limiter.admit(a, ip)).toEqual({ ok: true });
    const replies = await Promise.all(Array.from({ length: 20 }, () => limiter.admit(a, ip)));
    for (const reply of replies) {
      expect(reply.ok).toBe(false);
      if (!reply.ok) {
        expect(Number.isInteger(reply.retryAfter)).toBe(true);
        expect(reply.retryAfter).toBeGreaterThanOrEqual(1);
        expect(reply.retryAfter).toBeLessThanOrEqual(60);
      }
    }
    const keys = await redis.keys(`portal:rl:${a}:*`);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(new RegExp(`^portal:rl:${a}:ip:[\\w-]{43}$`));
    expect(keys[0]).not.toContain(ip);
    expect(await redis.zcard(keys[0]!)).toBe(2);
    expect(await redis.ttl(keys[0]!)).toBeGreaterThan(0);
    expect(await limiter.admit(a, '203.0.113.10')).toEqual({ ok: true });
    expect(await limiter.admit(b, ip)).toEqual({ ok: true });
  });
  it('wraps a real Redis outage without leaking driver text', async () => {
    const proxy = await startRedisFaultProxy(config.redis);
    const client = new Redis({
      ...redisOptions(config.redis),
      host: '127.0.0.1',
      port: proxy.port,
      ...AUTH_REDIS_OPTIONS,
      lazyConnect: true,
    });
    client.on('error', () => undefined);
    try {
      await client.connect();
      const limiter = make(client);
      const outage = proxy.outage(1000);
      const error: unknown = await limiter
        .admit(tenants[0]!, '203.0.113.99')
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PortalPublicLimiterError);
      expect(String(error)).toBe('Error: the public portal limiter is unavailable');
      await outage;
    } finally {
      client.disconnect();
      await proxy.close();
    }
  });
});
