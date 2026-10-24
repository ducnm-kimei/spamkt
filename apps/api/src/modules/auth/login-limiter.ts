// Failed-login limit per client address and tenant (S1-07e; US-TEN-02, issue #194, architecture.md
// §8): a sliding window in Redis, AUTH_LOGIN_IP_MAX_FAILURES attempts per
// AUTH_LOGIN_IP_WINDOW_SECONDS (default 20 per 10 minutes, S1-07a).
//
// Admission is a RESERVATION, atomic in Redis: admit() trims the window and, if fewer than
// maxFailures events remain, adds a pending event for this attempt and returns its ticket; else it
// refuses with Retry-After. So N concurrent attempts can never all pass a check-then-record race:
// with 19 prior failures exactly one of them is admitted. The login flow (S1-07f) calls admit()
// FIRST, before any credential lookup or argon2 work (429 AUTH_TOO_MANY_ATTEMPTS + Retry-After when
// refused); after a SUCCESSFUL login it calls forgive(ticket), which removes that pending event; a
// failed one simply keeps it (it is the failure). A crash between the two counts as a failure.
// Account lockout (user_credentials) is separate and judged after verification. Events are scored
// by Redis server time (TIME, microseconds: one clock for every API instance), members are unique,
// a key holds at most maxFailures events and expires one window after its last event, so memory is
// bounded. Retry-After is the time until the oldest event that keeps the window full leaves it
// (at least 1 s). Scripts are registered once per client (defineCommand: EVALSHA).
//
// Address buckets: an IPv4 address as itself (IPv4-mapped IPv6 included), an IPv6 address by its
// /64 (any client controls at least one /64), after canonical expansion so every spelling of one
// address lands in one bucket. The IP is the trusted request IP of S1-02 (req.ip under
// TRUST_PROXY), never a forwarded header read here. Keys
// `auth:login_fail:<tenant uuid>:<HMAC-SHA-256(bucket), base64url>`, the HMAC key derived (HKDF,
// info "login-limiter") from the AUTH_JWT_SECRET: tenants never share a counter, and Redis holds no
// address nor anything a dictionary over the IPv4 space could reverse.
//
// A Redis failure is a LoginLimiterError (fixed message, no cause): the caller refuses the login
// (503), it never skips the limit (owner decision: fail closed). Each call is bounded by
// AUTH_REDIS_OPTIONS (250 ms, also while ioredis queues it during a reconnect).
import { createHmac, createSecretKey, hkdfSync, type KeyObject, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { Redis, RedisOptions } from 'ioredis';
import { z } from 'zod';
import type { ApiAuthConfig } from '../../platform/config/auth.js';

/** Options of the authentication Redis client (merge over redisOptions(config.redis)): commands
 * queue while (re)connecting, but every call fails within 250 ms instead of waiting longer. */
export const AUTH_REDIS_OPTIONS = {
  commandTimeout: 250,
  connectTimeout: 1_000,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: true,
} as const satisfies RedisOptions;

const tenantId = z.uuid();
const TIME = `local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])
local window = tonumber(ARGV[2]) * 1000000`;

/** Reserve: 0 = admitted (pending member ARGV[3] added), else the seconds to wait. */
const RESERVE = `${TIME}
local max = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
local n = redis.call('ZCARD', KEYS[1])
if n >= max then
  local oldest = redis.call('ZRANGE', KEYS[1], n - max, n - max, 'WITHSCORES')
  local wait = math.ceil((tonumber(oldest[2]) + window - now) / 1000000)
  if wait < 1 then wait = 1 end
  return wait
end
redis.call('ZADD', KEYS[1], now, ARGV[3])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]) * 1000)
return 0`;

type LimiterCommands = {
  authLoginReserve(key: string, max: number, window: number, member: string): Promise<unknown>;
};
type LimiterRedis = Pick<Redis, 'defineCommand' | 'zrem'> & Partial<LimiterCommands>;

export type Admission =
  | { readonly allowed: true; readonly ticket: LoginTicket }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

/** One admitted attempt: hand it back to forgive() if the login succeeds. */
export interface LoginTicket {
  readonly key: string;
  readonly member: string;
}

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

/** The 8 hextets of a valid IPv6 address (zone dropped, embedded IPv4 converted). */
function hextets(address: string): number[] {
  let text = address.toLowerCase().split('%')[0]!;
  const v4 = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(2).map(Number) as [number, number, number, number];
    text = `${v4[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const gap = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill('0');
  return [...left, ...gap, ...right].map((part) => parseInt(part, 16));
}

/** The bucket of a client address: `v4:<a.b.c.d>` or `v6:<first 64 bits, expanded>`. */
export function addressBucket(ip: string): string {
  const family = isIP(ip.split('%')[0]!);
  if (family === 4) return `v4:${ip}`;
  if (family !== 6) throw new LoginLimiterInputError();
  const h = hextets(ip);
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) {
    return `v4:${h[6]! >> 8}.${h[6]! & 0xff}.${h[7]! >> 8}.${h[7]! & 0xff}`;
  }
  return `v6:${h
    .slice(0, 4)
    .map((x) => x.toString(16).padStart(4, '0'))
    .join(':')}::/64`;
}

/** The HMAC key of the address buckets, derived from the access-token secret (never stored). */
export function limiterKey(jwtSecret: KeyObject): KeyObject {
  const secret = jwtSecret.export();
  const derived = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), 'login-limiter', 32));
  secret.fill(0);
  const key = createSecretKey(derived);
  derived.fill(0);
  return key;
}

export class LoginLimiter {
  readonly #key: KeyObject;

  constructor(
    private readonly redis: LimiterRedis,
    private readonly auth: Pick<ApiAuthConfig, 'ipLimit' | 'jwtSecret'>,
  ) {
    this.#key = limiterKey(auth.jwtSecret);
    redis.defineCommand('authLoginReserve', { numberOfKeys: 1, lua: RESERVE });
  }

  /** The Redis key of (tenant, ip); throws LoginLimiterInputError for anything else. */
  keyOf(tenant: string, ip: string): string {
    if (!tenantId.safeParse(tenant).success) throw new LoginLimiterInputError();
    const mac = createHmac('sha256', this.#key).update(addressBucket(ip)).digest('base64url');
    return `auth:login_fail:${tenant.toLowerCase()}:${mac}`;
  }

  /** Reserves this attempt in the window of (tenant, ip), or refuses it with Retry-After. */
  async admit(tenant: string, ip: string): Promise<Admission> {
    const key = this.keyOf(tenant, ip);
    const member = randomUUID();
    const { maxFailures, windowSeconds } = this.auth.ipLimit;
    let reply: unknown;
    try {
      reply = await this.redis.authLoginReserve!(key, maxFailures, windowSeconds, member);
    } catch {
      throw new LoginLimiterError(); // the driver error is dropped: it may quote the key
    }
    if (!Number.isSafeInteger(reply) || (reply as number) < 0) throw new LoginLimiterError();
    return reply === 0
      ? { allowed: true, ticket: { key, member } }
      : { allowed: false, retryAfterSeconds: reply as number };
  }

  /** After a SUCCESSFUL login: the reserved attempt does not count as a failure. Best effort
   * (false if Redis failed: the attempt then stays counted until it leaves the window). */
  async forgive(ticket: LoginTicket): Promise<boolean> {
    try {
      await this.redis.zrem(ticket.key, ticket.member);
      return true;
    } catch {
      return false;
    }
  }
}
