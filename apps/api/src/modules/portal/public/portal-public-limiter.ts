import { createHmac, createSecretKey, hkdfSync, randomUUID, type KeyObject } from 'node:crypto';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { PortalPublicRateLimits } from '../../../platform/config/config.module.js';
import { addressBucket } from '../../auth/login-limiter.js';

export class PortalPublicLimiterError extends Error {
  constructor() {
    super('the public portal limiter is unavailable');
  }
}
// Redis time and atomic reservation; refused requests never extend or grow the window.
const RESERVE = `local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])
local max = tonumber(ARGV[1])
local window = tonumber(ARGV[2]) * 1000000
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
local n = redis.call('ZCARD', KEYS[1])
if n >= max then
  local oldest = redis.call('ZRANGE', KEYS[1], n - max, n - max, 'WITHSCORES')
  return math.max(1, math.ceil((tonumber(oldest[2]) + window - now) / 1000000))
end
redis.call('ZADD', KEYS[1], now, ARGV[3])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]) * 1000)
return 0`;
type Client = Redis & { portalPublicReserve(...args: (string | number)[]): Promise<unknown> };
/** `namespace` separates the Redis bucket (and the derived HMAC key) of the portal and brand
 * routes. Use a separate Redis client per namespace (`defineCommand` is per client). */
export class PortalPublicLimiter {
  readonly #key: KeyObject;
  constructor(
    private readonly redis: Redis,
    secret: KeyObject,
    private readonly limits: PortalPublicRateLimits,
    private readonly namespace: 'portal' | 'brand' = 'portal',
  ) {
    const source = secret.export();
    const derived = Buffer.from(
      hkdfSync(
        'sha256',
        source,
        Buffer.alloc(0),
        namespace === 'brand' ? 'brand-public-limiter' : 'portal-public-limiter',
        32,
      ),
    );
    source.fill(0);
    this.#key = createSecretKey(derived);
    derived.fill(0);
    redis.defineCommand('portalPublicReserve', { numberOfKeys: 1, lua: RESERVE });
  }
  async admit(
    tenantId: string,
    ip: string,
  ): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
    try {
      if (!z.uuid().safeParse(tenantId).success) throw new PortalPublicLimiterError();
      const hash = createHmac('sha256', this.#key).update(addressBucket(ip)).digest('base64url');
      const reply = await (this.redis as Client).portalPublicReserve(
        `${this.namespace}:rl:${tenantId.toLowerCase()}:ip:${hash}`,
        this.limits.ip.max,
        this.limits.ip.windowSeconds,
        randomUUID(),
      );
      if (typeof reply !== 'number' || !Number.isSafeInteger(reply) || reply < 0)
        throw new PortalPublicLimiterError();
      return reply === 0 ? { ok: true } : { ok: false, retryAfter: reply };
    } catch {
      throw new PortalPublicLimiterError();
    }
  }
}
