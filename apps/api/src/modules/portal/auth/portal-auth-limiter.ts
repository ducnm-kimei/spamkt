import { createHmac, createSecretKey, hkdfSync, randomUUID, type KeyObject } from 'node:crypto';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { addressBucket } from '../../auth/login-limiter.js';

// S11-03a: sliding-window limits of the customer-portal auth endpoints, per tenant. Counters live
// in Redis under HMAC hashes: no phone number or IP address is ever a Redis key or member.
export class PortalAuthLimiterError extends Error {
  constructor() {
    super('the portal auth limiter is unavailable');
  }
}

type Limit = { readonly max: number; readonly windowSeconds: number };
export const PORTAL_AUTH_LIMITS = {
  start: {
    phone: { max: 3, windowSeconds: 900 },
    ip: { max: 10, windowSeconds: 900 },
    tenant: { max: 300, windowSeconds: 3600 },
  },
  verify: {
    ip: { max: 20, windowSeconds: 600 },
    phone: { max: 10, windowSeconds: 900 },
  },
  login: { ip: { max: 20, windowSeconds: 600 } },
  change: { ip: { max: 20, windowSeconds: 600 } },
  reset: {
    ip: { max: 20, windowSeconds: 600 },
    tenant: { max: 60, windowSeconds: 3600 },
  },
  register: {
    ip: { max: 20, windowSeconds: 600 },
    tenant: { max: 60, windowSeconds: 3600 },
  },
} as const;

export type PortalAuthScope = keyof typeof PORTAL_AUTH_LIMITS;
export type PortalAuthSubject =
  | { readonly kind: 'ip'; readonly ip: string }
  | { readonly kind: 'phone'; readonly phoneE164: string; readonly purpose?: string }
  | { readonly kind: 'tenant' };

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
type Client = Redis & { portalAuthReserve(...args: (string | number)[]): Promise<unknown> };

export class PortalAuthLimiter {
  readonly #key: KeyObject;
  constructor(
    private readonly redis: Redis,
    secret: KeyObject,
  ) {
    const source = secret.export();
    const derived = Buffer.from(
      hkdfSync('sha256', source, Buffer.alloc(0), 'portal-auth-limiter', 32),
    );
    source.fill(0);
    this.#key = createSecretKey(derived);
    derived.fill(0);
    redis.defineCommand('portalAuthReserve', { numberOfKeys: 1, lua: RESERVE });
  }

  async admit(
    tenantId: string,
    scope: PortalAuthScope,
    subject: PortalAuthSubject,
  ): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
    try {
      if (!z.uuid().safeParse(tenantId).success) throw new PortalAuthLimiterError();
      const limits = PORTAL_AUTH_LIMITS[scope] as Partial<Record<string, Limit>>;
      const limit = limits[subject.kind];
      if (limit === undefined) throw new PortalAuthLimiterError();
      const input =
        subject.kind === 'ip'
          ? `ip:${addressBucket(subject.ip)}`
          : subject.kind === 'phone'
            ? `phone:${subject.phoneE164}:${subject.purpose ?? ''}`
            : 'tenant';
      const hash = createHmac('sha256', this.#key).update(input).digest('base64url');
      const reply = await (this.redis as Client).portalAuthReserve(
        `portal_auth:${scope}:${subject.kind}:${tenantId.toLowerCase()}:${hash}`,
        limit.max,
        limit.windowSeconds,
        randomUUID(),
      );
      if (typeof reply !== 'number' || !Number.isSafeInteger(reply) || reply < 0)
        throw new PortalAuthLimiterError();
      return reply === 0 ? { ok: true } : { ok: false, retryAfter: reply };
    } catch {
      throw new PortalAuthLimiterError();
    }
  }
}
