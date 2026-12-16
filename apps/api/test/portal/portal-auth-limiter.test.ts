// S11-03a: customer portal auth limiter on the real Valkey (Redis keys are HMAC hashes only).
import { createSecretKey, randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTH_REDIS_OPTIONS } from '../../src/modules/auth/login-limiter.js';
import {
  PORTAL_AUTH_LIMITS,
  PortalAuthLimiter,
  PortalAuthLimiterError,
} from '../../src/modules/portal/auth/portal-auth-limiter.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { startRedisFaultProxy } from '../support/redis-fault-proxy.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const secret = createSecretKey(randomBytes(32));
const redis = new Redis({
  ...redisOptions(config.redis),
  ...AUTH_REDIS_OPTIONS,
  lazyConnect: true,
});
const tenants = [uuid(), uuid(), uuid()];
const PHONE = '+84901234567';
const IP = '203.0.113.9';

beforeAll(async () => {
  await redis.connect();
});
afterAll(async () => {
  for (const tenant of tenants) {
    const keys = await redis.keys(`portal_auth:*:${tenant}:*`);
    if (keys.length) await redis.del(...keys);
  }
  await redis.quit();
});

describe('PortalAuthLimiter', () => {
  it('refuses the 4th start per phone with a retryAfter, per tenant', async () => {
    const limiter = new PortalAuthLimiter(redis, secret);
    const [a, b] = tenants as [string, string];
    const subject = { kind: 'phone', phoneE164: PHONE, purpose: 'register' } as const;
    for (let i = 0; i < PORTAL_AUTH_LIMITS.start.phone.max; i++) {
      expect(await limiter.admit(a, 'start', subject)).toEqual({ ok: true });
    }
    const refused = await limiter.admit(a, 'start', subject);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(Number.isInteger(refused.retryAfter)).toBe(true);
      expect(refused.retryAfter).toBeGreaterThanOrEqual(1);
      expect(refused.retryAfter).toBeLessThanOrEqual(900);
    }
    // Another tenant, another purpose and another scope count separately.
    expect(await limiter.admit(b, 'start', subject)).toEqual({ ok: true });
    expect(await limiter.admit(a, 'start', { ...subject, purpose: 'reset' })).toEqual({ ok: true });
    expect(await limiter.admit(a, 'verify', { kind: 'phone', phoneE164: PHONE })).toEqual({
      ok: true,
    });
  });

  it('admits exactly the limit under concurrency', async () => {
    const limiter = new PortalAuthLimiter(redis, secret);
    const max = PORTAL_AUTH_LIMITS.start.ip.max; // 10
    const replies = await Promise.all(
      Array.from({ length: 20 }, () => limiter.admit(tenants[0]!, 'start', { kind: 'ip', ip: IP })),
    );
    expect(replies.filter((r) => r.ok)).toHaveLength(max);
    expect(replies.filter((r) => !r.ok)).toHaveLength(20 - max);
  });

  it('bounds resets per tenant across many IPs, separately from other tenants and scopes', async () => {
    const limiter = new PortalAuthLimiter(redis, secret);
    const [, other, tenant] = tenants as [string, string, string];
    const { max } = PORTAL_AUTH_LIMITS.reset.tenant;
    for (let i = 0; i < max; i++) {
      expect(await limiter.admit(tenant, 'reset', { kind: 'tenant' })).toEqual({ ok: true });
    }
    const refused = await limiter.admit(tenant, 'reset', { kind: 'tenant' });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.retryAfter).toBeGreaterThanOrEqual(1);
      expect(refused.retryAfter).toBeLessThanOrEqual(PORTAL_AUTH_LIMITS.reset.tenant.windowSeconds);
    }
    // Another tenant, the reset IP counter and the start tenant counter are untouched.
    expect(await limiter.admit(other, 'reset', { kind: 'tenant' })).toEqual({ ok: true });
    expect(await limiter.admit(tenant, 'reset', { kind: 'ip', ip: IP })).toEqual({ ok: true });
    expect(await limiter.admit(tenant, 'start', { kind: 'tenant' })).toEqual({ ok: true });
  });

  it('counts register separately from reset, per tenant and per IP', async () => {
    const limiter = new PortalAuthLimiter(redis, secret);
    const [, , tenant] = tenants as [string, string, string];
    expect(PORTAL_AUTH_LIMITS.register.ip).toEqual({ max: 20, windowSeconds: 600 });
    expect(PORTAL_AUTH_LIMITS.register.tenant).toEqual({ max: 60, windowSeconds: 3600 });
    const ip = '203.0.113.77';
    for (let i = 0; i < PORTAL_AUTH_LIMITS.register.ip.max; i++)
      expect(await limiter.admit(tenant, 'register', { kind: 'ip', ip })).toEqual({ ok: true });
    expect((await limiter.admit(tenant, 'register', { kind: 'ip', ip })).ok).toBe(false);
    expect(await limiter.admit(tenant, 'reset', { kind: 'ip', ip })).toEqual({ ok: true });
    expect(await limiter.admit(tenant, 'register', { kind: 'tenant' })).toEqual({ ok: true });
  });

  it('keeps neither the phone nor the IP in any Redis key or member', async () => {
    const limiter = new PortalAuthLimiter(redis, secret);
    const tenant = tenants[1]!;
    await limiter.admit(tenant, 'login', { kind: 'ip', ip: IP });
    await limiter.admit(tenant, 'start', { kind: 'phone', phoneE164: PHONE, purpose: 'reset' });
    await limiter.admit(tenant, 'start', { kind: 'tenant' });
    const keys = await redis.keys(`portal_auth:*:${tenant}:*`);
    expect(keys.length).toBeGreaterThanOrEqual(3);
    for (const key of keys) {
      expect(key).toMatch(new RegExp(`^portal_auth:[a-z]+:[a-z]+:${tenant}:[\\w-]{43}$`));
      expect(key).not.toContain(IP);
      expect(key).not.toContain(PHONE.slice(1));
      for (const member of await redis.zrange(key, '0', '-1')) {
        expect(member).not.toContain(IP);
        expect(member).not.toContain(PHONE.slice(1));
      }
    }
  });

  it('refuses a subject the scope has no limit for, and a malformed tenant', async () => {
    const limiter = new PortalAuthLimiter(redis, secret);
    await expect(limiter.admit(tenants[0]!, 'login', { kind: 'tenant' })).rejects.toBeInstanceOf(
      PortalAuthLimiterError,
    );
    await expect(
      limiter.admit('not-a-uuid', 'login', { kind: 'ip', ip: IP }),
    ).rejects.toBeInstanceOf(PortalAuthLimiterError);
    await expect(
      limiter.admit(tenants[0]!, 'login', { kind: 'ip', ip: 'not an address' }),
    ).rejects.toBeInstanceOf(PortalAuthLimiterError);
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
      const limiter = new PortalAuthLimiter(client, secret);
      const outage = proxy.outage(1000);
      const error: unknown = await limiter
        .admit(tenants[0]!, 'reset', { kind: 'ip', ip: '203.0.113.99' })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PortalAuthLimiterError);
      expect(String(error)).toBe('Error: the portal auth limiter is unavailable');
      await outage;
    } finally {
      client.disconnect();
      await proxy.close();
    }
  });
});
