// Failed-login limit per client IP and tenant (S1-07e; US-TEN-02, issue #194, architecture.md §8):
// a sliding window in Redis, AUTH_LOGIN_IP_MAX_FAILURES failures per AUTH_LOGIN_IP_WINDOW_SECONDS
// (default 20 per 10 minutes, S1-07a). The login flow (S1-07f) calls admit() FIRST, before any
// credential lookup or argon2 work, and answers 429 AUTH_TOO_MANY_ATTEMPTS with Retry-After when it
// refuses; recordFailure() after every failed attempt. Account lockout (user_credentials) is
// separate and judged after verification. A success does not clear the IP window.
//
// Each (tenant, IP) is one sorted set of failure events scored by Redis server time (TIME, in
// microseconds: every API instance shares one clock), each member unique (time + random id), so
// concurrent failures never collapse into one. Both scripts run atomically in Redis. A key holds at
// most maxFailures events (older ones trimmed: they no longer change the answer) and expires one
// window after its last failure, so Redis memory stays bounded. Retry-After is the time until the
// oldest retained event leaves the window, at least 1 s.
//
// Keys: `auth:login_fail:<tenant uuid>:<sha256(ip), base64url>`: tenants never share a counter, and
// Redis holds no raw IP. The IP is the trusted request IP of S1-02 (req.ip under TRUST_PROXY), never
// a forwarded header read here. A Redis failure is a LoginLimiterError (fixed message, no cause):
// the caller refuses the login (503), it never skips the limit.
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { ApiAuthConfig } from '../../platform/config/auth.js';

const tenantId = z.uuid();

/** The window: `<count> >= maxFailures` refuses; returns 0 or the seconds to wait. */
const ADMIT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])
local window = tonumber(ARGV[2]) * 1000000
local max = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
local n = redis.call('ZCARD', KEYS[1])
if n < max then return 0 end
local oldest = redis.call('ZRANGE', KEYS[1], n - max, n - max, 'WITHSCORES')
local wait = math.ceil((tonumber(oldest[2]) + window - now) / 1000000)
if wait < 1 then wait = 1 end
return wait`;

/** One failure event, the window trimmed to the newest maxFailures, expiry one window ahead. */
const RECORD = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])
local window = tonumber(ARGV[2]) * 1000000
redis.call('ZADD', KEYS[1], now, t[1] .. t[2] .. ':' .. ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
redis.call('ZREMRANGEBYRANK', KEYS[1], 0, -(tonumber(ARGV[1]) + 1))
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]) * 1000)
return 1`;

export type Admission =
  { readonly allowed: true } | { readonly allowed: false; readonly retryAfterSeconds: number };

/** Redis did not answer (or answered nonsense): refuse the login, never skip the limit. */
export class LoginLimiterError extends Error {
  override readonly name = 'LoginLimiterError';
  constructor() {
    super('the login limiter is unavailable');
  }
}

/** A tenant id that is not a UUID or an IP that is not one (a caller bug, never a key). */
export class LoginLimiterInputError extends TypeError {
  override readonly name = 'LoginLimiterInputError';
  constructor() {
    super('login limiter needs a tenant UUID and an IP address');
  }
}

/** The Redis key of (tenant, ip); throws LoginLimiterInputError for anything else. */
export function loginFailureKey(tenant: string, ip: string): string {
  if (!tenantId.safeParse(tenant).success || isIP(ip) === 0) throw new LoginLimiterInputError();
  // One client, one counter: an IPv4-mapped IPv6 address (dual-stack listener) counts as its IPv4.
  const canonical = ip.toLowerCase().replace(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/, '$1');
  const digest = createHash('sha256').update(canonical).digest('base64url');
  return `auth:login_fail:${tenant.toLowerCase()}:${digest}`;
}

export class LoginLimiter {
  constructor(
    private readonly redis: Pick<Redis, 'eval'>,
    private readonly limits: ApiAuthConfig['ipLimit'],
  ) {}

  /** Whether this IP may attempt a login on this tenant now. */
  async admit(tenant: string, ip: string): Promise<Admission> {
    const key = loginFailureKey(tenant, ip);
    const wait = await this.run(ADMIT, key);
    return wait === 0 ? { allowed: true } : { allowed: false, retryAfterSeconds: wait };
  }

  /** Counts one failed login of this IP on this tenant. */
  async recordFailure(tenant: string, ip: string): Promise<void> {
    await this.run(RECORD, loginFailureKey(tenant, ip), randomUUID());
  }

  private async run(script: string, key: string, ...extra: string[]): Promise<number> {
    const { maxFailures, windowSeconds } = this.limits;
    let reply: unknown;
    try {
      reply = await this.redis.eval(script, 1, key, maxFailures, windowSeconds, ...extra);
    } catch {
      throw new LoginLimiterError(); // the driver error is dropped: it may quote the key
    }
    if (!Number.isSafeInteger(reply) || (reply as number) < 0) throw new LoginLimiterError();
    return reply as number;
  }
}
