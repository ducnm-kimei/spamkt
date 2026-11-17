import { createHash, createSecretKey, randomBytes } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APPOINTMENT_STATUSES } from '@spamkt/shared';
import { AuditError, sanitizeAuditEntry } from '../../src/modules/audit/audit-entry.js';
import { AUTH_REDIS_OPTIONS } from '../../src/modules/auth/login-limiter.js';
import {
  PublicBookingLimiter,
  PublicBookingLimiterError,
} from '../../src/modules/booking/public/public-booking-limiter.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';

const env = { ...process.env, NODE_ENV: 'test' };
const config = loadApiConfig(env);
const secret = createSecretKey(randomBytes(32));
const ip = '203.0.113.9';
const token = randomBytes(32).toString('base64url');
const digest = createHash('sha256').update(Buffer.from(token, 'base64url')).digest();

// These contracts need no Redis connection; they can be selected independently on the host.
describe('pure contracts', () => {
  it.each(APPOINTMENT_STATUSES)('anonymous status audit only accepts confirmed, not %s', (to) => {
    const entry = {
      action: 'appointment.status_changed',
      actor: { kind: 'anonymous' },
      objectId: uuid(),
      after: { from: 'proposed', to },
    };
    if (to === 'confirmed') expect(sanitizeAuditEntry(entry).actor.kind).toBe('anonymous');
    else {
      let caught: unknown;
      try {
        sanitizeAuditEntry(entry);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AuditError);
      expect(caught).toMatchObject({ code: 'AUDIT_ENTRY_INVALID' });
    }
  });
  it('merges strict per-bucket overrides without accepting unknown or invalid settings', () => {
    const result = loadApiConfig({
      ...env,
      BOOKING_PUBLIC_RATE_LIMITS: JSON.stringify({
        hold: { ip: { max: 2, windowSeconds: 30 }, token: { max: 1, windowSeconds: 90 } },
      }),
    });
    expect(result.bookingPublicRateLimits?.hold.ip.max).toBe(2);
    expect(result.bookingPublicRateLimits?.read.ip.max).toBe(60);
    for (const value of [
      '{',
      '{"typo":{}}',
      '{"read":{"ip":{"max":0,"windowSeconds":60}}}',
      '{"read":{"ip":{"max":2,"windowSeconds":60},"unexpected":true}}',
    ]) {
      expect(() => loadApiConfig({ ...env, BOOKING_PUBLIC_RATE_LIMITS: value })).toThrow(
        'BOOKING_PUBLIC_RATE_LIMITS',
      );
    }
  });
});

describe('Redis sliding windows', () => {
  const redis = new Redis({
    ...redisOptions(config.redis),
    ...AUTH_REDIS_OPTIONS,
    commandTimeout: 10_000,
    lazyConnect: true,
  });
  const tenants: string[] = [];
  const tenant = () => {
    const id = uuid();
    tenants.push(id);
    return id;
  };
  const make = (client = redis, ipMax = 2, tokenMax = 3, ipWindow = 60, tokenWindow = 120) =>
    new PublicBookingLimiter(client, secret, {
      ...config.bookingPublicRateLimits!,
      read: {
        ip: { max: ipMax, windowSeconds: ipWindow },
        token: { max: tokenMax, windowSeconds: tokenWindow },
      },
    });
  beforeAll(async () => {
    await redis.connect();
  });
  afterAll(async () => {
    for (const id of tenants) {
      const keys = await redis.keys(`booking:rl:${id}:*`);
      if (keys.length) await redis.del(...keys);
    }
    await redis.quit();
  });
  it('refuses above either threshold with the maximum integer Retry-After', async () => {
    const limiter = make(redis, 1, 1);
    const id = tenant();
    expect(await limiter.admit(id, 'read', ip, digest)).toEqual({ ok: true });
    const refused = await limiter.admit(id, 'read', ip, digest);
    expect(refused).toMatchObject({ ok: false });
    if (!refused.ok) {
      expect(Number.isInteger(refused.retryAfter)).toBe(true);
      expect(refused.retryAfter).toBeGreaterThanOrEqual(119);
      expect(refused.retryAfter).toBeLessThanOrEqual(120);
    }
  });
  it.each(['ip', 'token'] as const)('checks the %s window independently', async (axis) => {
    const limiter = make(redis, axis === 'ip' ? 1 : 10, axis === 'token' ? 1 : 10);
    const id = tenant();
    expect((await limiter.admit(id, 'read', ip, digest)).ok).toBe(true);
    const reply = await limiter.admit(
      id,
      'read',
      axis === 'token' ? '203.0.113.10' : ip,
      axis === 'ip' ? randomBytes(32) : digest,
    );
    expect(reply.ok).toBe(false);
  });
  it('reserves atomically and bounds stored events on refused floods', async () => {
    const limiter = make(redis, 2, 2);
    const id = tenant();
    const replies = await Promise.all(
      Array.from({ length: 20 }, () => limiter.admit(id, 'read', ip, digest)),
    );
    expect(replies.filter((r) => r.ok)).toHaveLength(2);
    for (const key of await redis.keys(`booking:rl:${id}:*`)) {
      expect(await redis.zcard(key)).toBe(2);
      expect(await redis.ttl(key)).toBeGreaterThan(0);
    }
  });
  it('keys contain tenant and HMACs, never raw token, digest or IP; tenants have independent counters', async () => {
    const limiter = make(redis, 1, 1);
    const a = tenant(),
      b = tenant();
    expect((await limiter.admit(a, 'read', ip, digest)).ok).toBe(true);
    expect((await limiter.admit(a, 'read', ip, digest)).ok).toBe(false);
    expect((await limiter.admit(b, 'read', ip, digest)).ok).toBe(true);
    const keys = await redis.keys(`booking:rl:${a}:*`);
    expect(keys).toHaveLength(2);
    for (const key of keys) {
      expect(key).toMatch(new RegExp(`^booking:rl:${a}:read:(ip|tok):[\\w-]{43}$`));
      for (const raw of [
        ip,
        token,
        digest.toString('hex'),
        digest.toString('base64'),
        digest.toString('base64url'),
      ])
        expect(key).not.toContain(raw);
    }
  });
  it('opens the sliding window again after expiry', async () => {
    const limiter = make(redis, 1, 1, 1, 1);
    const id = tenant();
    expect((await limiter.admit(id, 'read', ip, digest)).ok).toBe(true);
    expect((await limiter.admit(id, 'read', ip, digest)).ok).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect((await limiter.admit(id, 'read', ip, digest)).ok).toBe(true);
  });
  it('times out when a real TCP peer accepts but never replies', async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing TCP address');
    const silent = new Redis({ host: '127.0.0.1', port: address.port, ...AUTH_REDIS_OPTIONS });
    silent.on('error', () => undefined);
    try {
      const started = Date.now();
      await expect(make(silent).admit(tenant(), 'read', ip, digest)).rejects.toThrow(
        PublicBookingLimiterError,
      );
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      silent.disconnect();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
  it('fails closed within the command bound without exposing driver details', async () => {
    const down = new Redis({ host: '127.0.0.1', port: 1, ...AUTH_REDIS_OPTIONS });
    down.on('error', () => undefined);
    try {
      const started = Date.now();
      const error: unknown = await make(down)
        .admit(tenant(), 'read', ip, digest)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PublicBookingLimiterError);
      expect(Date.now() - started).toBeLessThan(2000);
      for (const raw of [ip, token, digest.toString('hex')])
        expect(String(error)).not.toContain(raw);
    } finally {
      down.disconnect();
    }
  });
});
