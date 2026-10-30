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
// (at least 1 s). A refusal also says if it is the window's first (`auth:login_refused:...` SET NX
// for one window): only that one is audited, so refused floods never flood the audit log. Scripts are registered once per client (defineCommand: EVALSHA).
//
// Address buckets: an IPv4 address as itself (IPv4-mapped IPv6 included), an IPv6 address by its
// /64 (any client controls at least one /64), after canonical expansion so every spelling of one
// address lands in one bucket. The IP is the trusted request IP of S1-02 (req.ip under
// TRUST_PROXY), never a forwarded header read here. Keys
// `auth:login_fail:<tenant uuid>:<HMAC-SHA-256(bucket), base64url>`, the HMAC key derived (HKDF,
// info "login-limiter") from the AUTH_JWT_SECRET: tenants never share a counter, and Redis holds no
// address nor anything a dictionary over the IPv4 space could reverse. The Super Admin login
// (S1-15j) uses its own limiter: namespace `platform` (keys `platform:login_fail:...`), its HMAC
// key derived from the platform signing secret, one fixed scope instead of a tenant.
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

/** DI token of the limiter of POST /me/password (namespace `password`). */
export const PASSWORD_CHANGE_LIMITER = Symbol('PASSWORD_CHANGE_LIMITER');

const tenantId = z.uuid();
const TIME = `local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])
local window = tonumber(ARGV[2]) * 1000000`;

/** Reserve: {0, 0} = admitted (pending member ARGV[3] added), else {seconds to wait, 1 if this is
 * the first refusal of the window (KEYS[2] SET NX for one window), else 0}. */
const RESERVE = `${TIME}
local max = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
local n = redis.call('ZCARD', KEYS[1])
if n >= max then
  local oldest = redis.call('ZRANGE', KEYS[1], n - max, n - max, 'WITHSCORES')
  local wait = math.ceil((tonumber(oldest[2]) + window - now) / 1000000)
  if wait < 1 then wait = 1 end
  local first = redis.call('SET', KEYS[2], '1', 'NX', 'PX', tonumber(ARGV[2]) * 1000)
  if first then return {wait, 1} end
  return {wait, 0}
end
redis.call('ZADD', KEYS[1], now, ARGV[3])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]) * 1000)
return {0, 0}`;

type LimiterCommands = {
  authLoginReserve(
    ...args: [key: string, refused: string, max: number, window: number, member: string]
  ): Promise<unknown>;
};
type LimiterRedis = Pick<Redis, 'defineCommand' | 'zrem'> & Partial<LimiterCommands>;

export type Admission =
  | { readonly allowed: true; readonly ticket: LoginTicket }
  | {
      readonly allowed: false;
      readonly retryAfterSeconds: number;
      /** The first refusal of (tenant, address) in this window: the only one to audit. */
      readonly firstRefusal: boolean;
    };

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

/** Namespaces of the login OTP step (S1-11): `otp` limits verify attempts per IP and per user
 * (ipLimit window); `otp_resend` limits resends per user, built with an ipLimit of
 * OTP_MAX_RESENDS per OTP_RESEND_WINDOW_SECONDS and used through admitUser ONLY. */
const USER_ONLY_NAMESPACES: readonly string[] = ['otp_resend'];

export class LoginLimiter {
  readonly #key: KeyObject;

  constructor(
    private readonly redis: LimiterRedis,
    private readonly auth: Pick<ApiAuthConfig, 'ipLimit' | 'jwtSecret'>,
    private readonly namespace:
      'auth' | 'platform' | 'password' | 'credential' | 'otp' | 'otp_resend' = 'auth',
  ) {
    this.#key = limiterKey(auth.jwtSecret);
    redis.defineCommand('authLoginReserve', { numberOfKeys: 2, lua: RESERVE });
  }

  /** The Redis key of (tenant, ip); throws LoginLimiterInputError for anything else. */
  keyOf(tenant: string, ip: string): string {
    if (!tenantId.safeParse(tenant).success) throw new LoginLimiterInputError();
    const mac = createHmac('sha256', this.#key).update(addressBucket(ip)).digest('base64url');
    return `${this.namespace}:login_fail:${tenant.toLowerCase()}:${mac}`;
  }

  /** Reserves this attempt in the window of (tenant, ip), or refuses it with Retry-After. */
  async admit(tenant: string, ip: string): Promise<Admission> {
    if (USER_ONLY_NAMESPACES.includes(this.namespace)) {
      throw new LoginLimiterInputError(); // misuse: this namespace has no per-IP window
    }
    return this.#reserve(this.keyOf(tenant, ip));
  }

  /** Same window per (tenant, user id): the password-change route (S1-09h) limits per account. */
  async admitUser(tenant: string, userId: string): Promise<Admission> {
    if (!tenantId.safeParse(tenant).success || !tenantId.safeParse(userId).success) {
      throw new LoginLimiterInputError();
    }
    const mac = createHmac('sha256', this.#key)
      .update(`user:${userId.toLowerCase()}`)
      .digest('base64url');
    return this.#reserve(`${this.namespace}:login_fail:${tenant.toLowerCase()}:${mac}`);
  }

  async #reserve(key: string): Promise<Admission> {
    const member = randomUUID();
    const { maxFailures, windowSeconds } = this.auth.ipLimit;
    let reply: unknown;
    try {
      const refused = key.replace(':login_fail:', ':login_refused:');
      reply = await this.redis.authLoginReserve!(key, refused, maxFailures, windowSeconds, member);
    } catch {
      throw new LoginLimiterError(); // the driver error is dropped: it may quote the key
    }
    const [wait, first] = Array.isArray(reply) ? (reply as unknown[]) : [];
    if (!Number.isSafeInteger(wait) || (wait as number) < 0 || (first !== 0 && first !== 1)) {
      throw new LoginLimiterError();
    }
    return wait === 0
      ? { allowed: true, ticket: { key, member } }
      : { allowed: false, retryAfterSeconds: wait as number, firstRefusal: first === 1 };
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
