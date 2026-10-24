// Failed-login sliding window (S1-07e) on the Compose Redis (test-owned keys: a fresh tenant UUID
// per test). Windows are seconds long here so expiry runs in real Redis time.
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  LoginLimiter,
  LoginLimiterError,
  LoginLimiterInputError,
  loginFailureKey,
} from '../../src/modules/auth/login-limiter.js';
import { AUTH_REDIS_OPTIONS } from '../../src/modules/auth/session-status.service.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const redis = new Redis({
  ...redisOptions(config.redis),
  ...AUTH_REDIS_OPTIONS,
  lazyConnect: true,
});
const IP = '203.0.113.9';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  await redis.connect();
});
afterAll(async () => {
  await redis.quit();
});

describe('LoginLimiter', () => {
  it('admits up to the threshold, then refuses with Retry-After within the window (defaults)', async () => {
    const limiter = new LoginLimiter(redis, config.auth!.ipLimit);
    expect(config.auth!.ipLimit).toEqual({ maxFailures: 20, windowSeconds: 600 });
    const tenant = uuidv7();
    for (let i = 0; i < 20; i++) {
      expect(await limiter.admit(tenant, IP)).toEqual({ allowed: true });
      await limiter.recordFailure(tenant, IP);
    }
    const refused = await limiter.admit(tenant, IP);
    expect(refused.allowed).toBe(false);
    const wait = refused.allowed ? 0 : refused.retryAfterSeconds;
    expect(wait).toBeGreaterThan(590);
    expect(wait).toBeLessThanOrEqual(600);
  });

  it('restores admission once the window passes; Retry-After follows the oldest kept failure', async () => {
    const limiter = new LoginLimiter(redis, { maxFailures: 3, windowSeconds: 3 });
    const tenant = uuidv7();
    await limiter.recordFailure(tenant, IP);
    await sleep(1_100);
    await limiter.recordFailure(tenant, IP);
    await limiter.recordFailure(tenant, IP);
    expect(await limiter.admit(tenant, IP)).toEqual({ allowed: false, retryAfterSeconds: 2 });
    await sleep(2_000); // the first failure left the window: 2 of 3 remain
    expect(await limiter.admit(tenant, IP)).toEqual({ allowed: true });
  });

  it('counts concurrent failures exactly and keeps tenants and addresses apart', async () => {
    const limiter = new LoginLimiter(redis, { maxFailures: 20, windowSeconds: 60 });
    const [a, b] = [uuidv7(), uuidv7()];
    await Promise.all(Array.from({ length: 12 }, () => limiter.recordFailure(a, IP)));
    expect(await redis.zcard(loginFailureKey(a, IP))).toBe(12);
    expect(await redis.exists(loginFailureKey(b, IP))).toBe(0);
    expect(await limiter.admit(b, IP)).toEqual({ allowed: true });
    expect(await limiter.admit(a, '203.0.113.10')).toEqual({ allowed: true });
    // A dual-stack listener's IPv4-mapped form is the same client.
    expect(loginFailureKey(a, `::ffff:${IP}`)).toBe(loginFailureKey(a, IP));
    expect(loginFailureKey(a, IP)).not.toContain(IP);
    expect(loginFailureKey(a, IP)).toMatch(new RegExp(`^auth:login_fail:${a}:[\\w-]{43}$`));
  });

  it('bounds the memory of a key: at most maxFailures events, expiring one window ahead', async () => {
    const limiter = new LoginLimiter(redis, { maxFailures: 5, windowSeconds: 60 });
    const tenant = uuidv7();
    for (let i = 0; i < 30; i++) await limiter.recordFailure(tenant, IP);
    const key = loginFailureKey(tenant, IP);
    expect(await redis.zcard(key)).toBe(5);
    const ttl = await redis.pttl(key);
    expect(ttl).toBeGreaterThan(55_000);
    expect(ttl).toBeLessThanOrEqual(60_000);
  });

  it('refuses malformed input and turns any Redis failure into LoginLimiterError', async () => {
    const limiter = new LoginLimiter(redis, { maxFailures: 5, windowSeconds: 60 });
    for (const [tenant, ip] of [
      ['demo', IP],
      [uuidv7(), 'x-forwarded-for'],
      [uuidv7(), ''],
      [uuidv7(), `${IP}:*`],
    ])
      await expect(limiter.admit(tenant!, ip!)).rejects.toThrow(LoginLimiterInputError);
    const down = new Redis({
      host: '127.0.0.1',
      port: 1,
      ...AUTH_REDIS_OPTIONS,
      lazyConnect: true,
    });
    down.on('error', () => undefined);
    const offline = new LoginLimiter(down, { maxFailures: 5, windowSeconds: 60 });
    const error = await offline.admit(uuidv7(), IP).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LoginLimiterError);
    expect(String(error)).not.toContain(IP);
    await expect(offline.recordFailure(uuidv7(), IP)).rejects.toThrow(LoginLimiterError);
    const nonsense = new LoginLimiter({ eval: async () => 'OK' } as never, {
      maxFailures: 5,
      windowSeconds: 60,
    });
    await expect(nonsense.admit(uuidv7(), IP)).rejects.toThrow(LoginLimiterError);
    down.disconnect();
  });
});
