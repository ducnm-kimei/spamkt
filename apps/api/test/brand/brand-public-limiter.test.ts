// Brand-route limiter (S23-02b): BRAND_PUBLIC_RATE_LIMITS configuration and the 'brand' namespace of
// PortalPublicLimiter (own Redis keys, own HMAC key), against a real Redis. Nothing leaves the host.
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

describe('brand public configuration', () => {
  it('defaults to 300 requests per minute and accepts a strict override', () => {
    expect(config.brandPublicRateLimits).toEqual({ ip: { max: 300, windowSeconds: 60 } });
    expect(loadApiConfig({ ...env, BRAND_PUBLIC_RATE_LIMITS: '' }).brandPublicRateLimits).toEqual({
      ip: { max: 300, windowSeconds: 60 },
    });
    expect(
      loadApiConfig({ ...env, BRAND_PUBLIC_RATE_LIMITS: '{"ip":{"max":2,"windowSeconds":30}}' })
        .brandPublicRateLimits,
    ).toEqual({ ip: { max: 2, windowSeconds: 30 } });
  });
  it('leaves the portal limits alone', () => {
    expect(
      loadApiConfig({ ...env, BRAND_PUBLIC_RATE_LIMITS: '{"ip":{"max":2,"windowSeconds":30}}' })
        .portalPublicRateLimits,
    ).toEqual(config.portalPublicRateLimits);
  });
  it.each([
    '{',
    '{}',
    '{"extra":1}',
    '{"ip":{"max":0,"windowSeconds":60}}',
    '{"ip":{"max":2,"windowSeconds":60,"token":2}}',
  ])('rejects invalid config %s without values', (raw) => {
    expect(() => loadApiConfig({ ...env, BRAND_PUBLIC_RATE_LIMITS: raw })).toThrow(
      new ConfigError([], ['BRAND_PUBLIC_RATE_LIMITS']),
    );
  });
});

describe('brand public Redis limiter', () => {
  const client = () =>
    new Redis({ ...redisOptions(config.redis), ...AUTH_REDIS_OPTIONS, lazyConnect: true });
  // One client per namespace: defineCommand is per client.
  const brandRedis = client();
  const portalRedis = client();
  const tenants = [uuid(), uuid()];
  const brand = (max = 2) =>
    new PortalPublicLimiter(brandRedis, secret, { ip: { max, windowSeconds: 60 } }, 'brand');
  const portal = (max = 2) =>
    new PortalPublicLimiter(portalRedis, secret, { ip: { max, windowSeconds: 60 } });
  beforeAll(async () => {
    await Promise.all([brandRedis.connect(), portalRedis.connect()]);
  });
  afterAll(async () => {
    for (const tenant of tenants) {
      for (const prefix of ['brand', 'portal']) {
        const keys = await brandRedis.keys(`${prefix}:rl:${tenant}:*`);
        if (keys.length) await brandRedis.del(...keys);
      }
    }
    await Promise.all([brandRedis.quit(), portalRedis.quit()]);
  });

  it('enforces the brand limit per tenant and IP', async () => {
    const limiter = brand(2);
    const [a, b] = tenants as [string, string];
    const ip = '203.0.113.21';
    expect(await limiter.admit(a, ip)).toEqual({ ok: true });
    expect(await limiter.admit(a.toUpperCase(), ip)).toEqual({ ok: true });
    const refused = await limiter.admit(a, ip);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(Number.isInteger(refused.retryAfter)).toBe(true);
      expect(refused.retryAfter).toBeGreaterThanOrEqual(1);
      expect(refused.retryAfter).toBeLessThanOrEqual(60);
    }
    expect(await limiter.admit(a, '203.0.113.22')).toEqual({ ok: true });
    expect(await limiter.admit(b, ip)).toEqual({ ok: true });
  });

  it('keeps the brand and portal buckets apart, under their own key prefixes', async () => {
    const id = tenants[0]!;
    const ip = '203.0.113.31';
    const portalLimiter = portal(1);
    expect(await portalLimiter.admit(id, ip)).toEqual({ ok: true });
    expect((await portalLimiter.admit(id, ip)).ok).toBe(false);
    // The portal bucket is exhausted; the brand bucket of the same tenant and IP is untouched.
    expect(await brand(1).admit(id, ip)).toEqual({ ok: true });
    expect((await brand(1).admit(id, ip)).ok).toBe(false);
    const portalKeys = await brandRedis.keys(`portal:rl:${id}:ip:*`);
    const brandKeys = await brandRedis.keys(`brand:rl:${id}:ip:*`);
    expect(portalKeys.length).toBeGreaterThanOrEqual(1);
    expect(brandKeys.length).toBeGreaterThanOrEqual(1);
    for (const key of portalKeys)
      expect(key).toMatch(new RegExp(`^portal:rl:${id}:ip:[\\w-]{43}$`));
    for (const key of brandKeys) {
      expect(key).toMatch(new RegExp(`^brand:rl:${id}:ip:[\\w-]{43}$`));
      expect(key).not.toContain(ip);
    }
    // Different derived HMAC keys: the same IP hashes differently in the two namespaces.
    const hashOf = (key: string) => key.split(':ip:')[1];
    expect(portalKeys.map(hashOf)).not.toEqual(expect.arrayContaining(brandKeys.map(hashOf)));
  });

  it('wraps a real Redis outage without leaking driver text', async () => {
    const proxy = await startRedisFaultProxy(config.redis);
    const down = new Redis({
      ...redisOptions(config.redis),
      host: '127.0.0.1',
      port: proxy.port,
      ...AUTH_REDIS_OPTIONS,
      lazyConnect: true,
    });
    down.on('error', () => undefined);
    try {
      await down.connect();
      const limiter = new PortalPublicLimiter(
        down,
        secret,
        { ip: { max: 2, windowSeconds: 60 } },
        'brand',
      );
      const outage = proxy.outage(1000);
      const error: unknown = await limiter
        .admit(tenants[0]!, '203.0.113.99')
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PortalPublicLimiterError);
      expect(String(error)).toBe('Error: the public portal limiter is unavailable');
      await outage;
    } finally {
      down.disconnect();
      await proxy.close();
    }
  });
});
