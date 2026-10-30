// Failed-login sliding window (S1-07e) on the Compose Redis (test-owned keys: a fresh tenant UUID
// per test). Windows are seconds long here so expiry runs in real Redis time.
import { createSecretKey, randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addressBucket,
  AUTH_REDIS_OPTIONS,
  LoginLimiter,
  LoginLimiterError,
  LoginLimiterInputError,
} from '../../src/modules/auth/login-limiter.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
/** The production client options, but a test-only 10 s command bound: 500 concurrent scripts on a
 * loaded machine may queue past the 250 ms production bound (a LoginLimiterError, not a race). The
 * production options themselves are kept where they are the subject (connecting, unreachable). */
const TEST_REDIS_OPTIONS = { ...AUTH_REDIS_OPTIONS, commandTimeout: 10_000 };
const redis = new Redis({
  ...redisOptions(config.redis),
  ...TEST_REDIS_OPTIONS,
  lazyConnect: true,
});
const IP = '203.0.113.9';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const secret = createSecretKey(randomBytes(32));
const limiterOf = (maxFailures: number, windowSeconds: number, client: Redis = redis) =>
  new LoginLimiter(client, { ipLimit: { maxFailures, windowSeconds }, jwtSecret: secret });
/** n failed attempts: admitted and kept (never forgiven). */
const fail = async (limiter: LoginLimiter, tenant: string, n: number, ip = IP) => {
  for (let i = 0; i < n; i++) expect((await limiter.admit(tenant, ip)).allowed).toBe(true);
};

beforeAll(async () => {
  await redis.connect();
});
afterAll(async () => {
  await redis.quit();
});

describe('LoginLimiter', () => {
  it('admits up to the threshold, then refuses with Retry-After within the window (defaults)', async () => {
    expect(config.auth!.ipLimit).toEqual({ maxFailures: 20, windowSeconds: 600 });
    const limiter = new LoginLimiter(redis, config.auth!);
    const tenant = uuidv7();
    await fail(limiter, tenant, 20);
    const refused = await limiter.admit(tenant, IP);
    expect(refused.allowed).toBe(false);
    const wait = refused.allowed ? 0 : refused.retryAfterSeconds;
    expect(wait).toBeGreaterThan(590);
    expect(wait).toBeLessThanOrEqual(600);
  });

  it('reserves atomically: 500 concurrent attempts after 19 failures admit exactly one', async () => {
    const limiter = limiterOf(20, 600);
    const tenant = uuidv7();
    await fail(limiter, tenant, 19);
    const outcomes = await Promise.all(
      Array.from({ length: 500 }, () => limiter.admit(tenant, IP)),
    );
    expect(outcomes.filter((o) => o.allowed)).toHaveLength(1);
    expect(await redis.zcard(limiter.keyOf(tenant, IP))).toBe(20);
  });

  it('flags only the first refusal of a window (the one to audit)', async () => {
    const limiter = limiterOf(2, 2);
    const tenant = uuidv7();
    await fail(limiter, tenant, 2);
    const refusals = await Promise.all(Array.from({ length: 20 }, () => limiter.admit(tenant, IP)));
    expect(refusals.filter((r) => !r.allowed && r.firstRefusal)).toHaveLength(1);
    expect(refusals.every((r) => !r.allowed)).toBe(true);
    await sleep(2_100); // a new window: a new first refusal once it fills again
    await fail(limiter, tenant, 2);
    expect(await limiter.admit(tenant, IP)).toMatchObject({ allowed: false, firstRefusal: true });
  });

  it('a successful login is forgiven: its reservation stops counting', async () => {
    const limiter = limiterOf(3, 600);
    const tenant = uuidv7();
    await fail(limiter, tenant, 2);
    const ok = await limiter.admit(tenant, IP);
    expect(ok.allowed && (await limiter.forgive(ok.ticket))).toBe(true);
    expect(await redis.zcard(limiter.keyOf(tenant, IP))).toBe(2);
    expect((await limiter.admit(tenant, IP)).allowed).toBe(true); // the 3rd failure
    expect((await limiter.admit(tenant, IP)).allowed).toBe(false);
  });

  it('restores admission once the window passes; Retry-After follows the oldest kept failure', async () => {
    const limiter = limiterOf(3, 3);
    const tenant = uuidv7();
    await fail(limiter, tenant, 1);
    await sleep(1_100);
    await fail(limiter, tenant, 2);
    expect(await limiter.admit(tenant, IP)).toEqual({
      allowed: false,
      retryAfterSeconds: 2,
      firstRefusal: true,
    });
    await sleep(2_000); // the first failure left the window: 2 of 3 remain
    expect((await limiter.admit(tenant, IP)).allowed).toBe(true);
  });

  it('bounds the memory of a key: at most maxFailures events, expiring one window ahead', async () => {
    const limiter = limiterOf(5, 60);
    const tenant = uuidv7();
    for (let i = 0; i < 30; i++) await limiter.admit(tenant, IP);
    const key = limiter.keyOf(tenant, IP);
    expect(await redis.zcard(key)).toBe(5);
    const ttl = await redis.pttl(key);
    expect(ttl).toBeGreaterThan(55_000);
    expect(ttl).toBeLessThanOrEqual(60_000);
  });
});

describe('OTP namespaces', () => {
  it('limits resends per tenant and user in their own rolling window', async () => {
    const resend = new LoginLimiter(
      redis,
      { ipLimit: { maxFailures: 3, windowSeconds: 900 }, jwtSecret: secret },
      'otp_resend',
    );
    const tenant = uuidv7();
    const user = uuidv7();
    for (let i = 0; i < 3; i++) expect((await resend.admitUser(tenant, user)).allowed).toBe(true);
    expect((await resend.admitUser(tenant, user)).allowed).toBe(false);
    expect((await resend.admitUser(tenant, uuidv7())).allowed).toBe(true); // another user
    expect((await resend.admitUser(uuidv7(), user)).allowed).toBe(true); // another tenant
    const otp = new LoginLimiter(redis, config.auth!, 'otp');
    expect((await otp.admitUser(tenant, user)).allowed).toBe(true); // own namespace
    expect(resend.keyOf(tenant, IP).startsWith(`otp_resend:login_fail:${tenant}:`)).toBe(true);
    await expect(resend.admit(tenant, IP)).rejects.toThrow(); // user-only namespace
  });
});

describe('address buckets and keys', () => {
  it('puts every spelling of an address, and a whole IPv6 /64, in one bucket', () => {
    const v6 = [
      '2001:db8:0:0:1::7',
      '2001:DB8::1:0:0:7',
      '2001:0db8:0000:0000:0001:0000:0000:0007',
      '2001:db8::ffff:ffff:ffff:ffff', // another address of the same /64
      '2001:db8::1%eth0',
    ];
    for (const ip of v6) expect(addressBucket(ip), ip).toBe('v6:2001:0db8:0000:0000::/64');
    expect(addressBucket('2001:db8:0:1::1')).toBe('v6:2001:0db8:0000:0001::/64'); // next /64
    for (const ip of [IP, `::ffff:${IP}`, '::FFFF:cb00:7109', '0:0:0:0:0:ffff:203.0.113.9'])
      expect(addressBucket(ip), ip).toBe(`v4:${IP}`);
    expect(addressBucket('::1')).toBe('v6:0000:0000:0000:0000::/64');
    expect(addressBucket('::')).toBe('v6:0000:0000:0000:0000::/64');
  });

  it('keys by tenant and an HMAC of the bucket under a key derived from the JWT secret', async () => {
    const limiter = limiterOf(20, 60);
    const [a, b] = [uuidv7(), uuidv7()];
    const key = limiter.keyOf(a, IP);
    expect(key).toMatch(new RegExp(`^auth:login_fail:${a}:[\\w-]{43}$`));
    expect(key).not.toContain(IP);
    expect(limiter.keyOf(a, `::ffff:${IP}`)).toBe(key);
    expect(limiter.keyOf(b, IP)).not.toBe(key);
    expect(limiter.keyOf(a, '2001:db8::1')).toBe(limiter.keyOf(a, '2001:db8::2'));
    expect(limiterOf(20, 60).keyOf(a, IP)).toBe(key); // same secret, same key
    const other = new LoginLimiter(redis, {
      ipLimit: { maxFailures: 20, windowSeconds: 60 },
      jwtSecret: createSecretKey(randomBytes(32)),
    });
    expect(other.keyOf(a, IP)).not.toBe(key);
    await fail(limiter, a, 3);
    expect(await redis.exists(limiter.keyOf(b, IP))).toBe(0);
    expect(await redis.exists(limiter.keyOf(a, '203.0.113.10'))).toBe(0);
  });

  it('refuses malformed input', async () => {
    const limiter = limiterOf(5, 60);
    for (const [tenant, ip] of [
      ['demo', IP],
      [uuidv7(), 'x-forwarded-for'],
      [uuidv7(), ''],
      [uuidv7(), `${IP}:443`],
      [uuidv7(), '01.2.3.4'],
    ])
      await expect(limiter.admit(tenant!, ip!)).rejects.toThrow(LoginLimiterInputError);
  });
});

describe('Redis availability', () => {
  it('queues a call made before the client has connected (no reconnect-blip 503)', async () => {
    const fresh = new Redis({ ...redisOptions(config.redis), ...AUTH_REDIS_OPTIONS });
    fresh.on('error', () => undefined);
    const outcome = await limiterOf(5, 60, fresh).admit(uuidv7(), IP); // sent while connecting
    expect(outcome.allowed).toBe(true);
    await fresh.quit();
  });

  it('fails a call to an unreachable Redis within the bound, as LoginLimiterError', async () => {
    const down = new Redis({ host: '127.0.0.1', port: 1, ...AUTH_REDIS_OPTIONS });
    down.on('error', () => undefined);
    const offline = limiterOf(5, 60, down);
    const started = Date.now();
    const error = await offline.admit(uuidv7(), IP).catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(error).toBeInstanceOf(LoginLimiterError);
    expect(String(error)).not.toContain(IP);
    const ticket = { key: 'auth:login_fail:x', member: 'y' };
    expect(await offline.forgive(ticket)).toBe(false); // best effort, never throws
    down.disconnect();
  });

  it('treats a nonsense reply as unavailable', async () => {
    const nonsense = limiterOf(5, 60, {
      defineCommand: () => undefined,
      zrem: async () => 0,
      authLoginReserve: async () => 'OK',
    } as never);
    await expect(nonsense.admit(uuidv7(), IP)).rejects.toThrow(LoginLimiterError);
  });
});
