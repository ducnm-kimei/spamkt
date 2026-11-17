import { createHmac, createSecretKey, hkdfSync, randomUUID, type KeyObject } from 'node:crypto';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { BookingPublicRateLimits } from '../../../platform/config/config.module.js';
import { addressBucket } from '../../auth/login-limiter.js';

export type PublicBookingBucket = keyof BookingPublicRateLimits;
export class PublicBookingLimiterError extends Error {
  constructor() {
    super('the public booking limiter is unavailable');
  }
}
// Both dimensions are reserved in one script. Refusals never grow the sorted sets.
const RESERVE = `local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])
local wait = 0
for i = 1, 2 do
  local max = tonumber(ARGV[i * 2 - 1])
  local window = tonumber(ARGV[i * 2]) * 1000000
  redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', now - window)
  local n = redis.call('ZCARD', KEYS[i])
  if n >= max then
    local oldest = redis.call('ZRANGE', KEYS[i], n - max, n - max, 'WITHSCORES')
    wait = math.max(wait, 1, math.ceil((tonumber(oldest[2]) + window - now) / 1000000))
  end
end
if wait > 0 then return wait end
for i = 1, 2 do
  redis.call('ZADD', KEYS[i], now, ARGV[5])
  redis.call('PEXPIRE', KEYS[i], tonumber(ARGV[i * 2]) * 1000)
end
return 0`;
type Client = Redis & { bookingPublicReserve(...args: (string | number)[]): Promise<unknown> };
export class PublicBookingLimiter {
  readonly #key: KeyObject;
  constructor(
    private readonly redis: Redis,
    secret: KeyObject,
    private readonly limits: BookingPublicRateLimits,
  ) {
    const source = secret.export();
    const derived = Buffer.from(
      hkdfSync('sha256', source, Buffer.alloc(0), 'booking-public-limiter', 32),
    );
    source.fill(0);
    this.#key = createSecretKey(derived);
    derived.fill(0);
    redis.defineCommand('bookingPublicReserve', { numberOfKeys: 2, lua: RESERVE });
  }
  async admit(
    tenantId: string,
    bucket: PublicBookingBucket,
    ip: string,
    digest: Buffer,
  ): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
    try {
      if (!z.uuid().safeParse(tenantId).success || digest.length !== 32)
        throw new PublicBookingLimiterError();
      const key = (axis: string, value: string | Buffer) =>
        `booking:rl:${tenantId.toLowerCase()}:${bucket}:${axis}:${createHmac('sha256', this.#key).update(value).digest('base64url')}`;
      const { ip: address, token } = this.limits[bucket];
      const reply = await (this.redis as Client).bookingPublicReserve(
        key('ip', addressBucket(ip)),
        key('tok', digest),
        address.max,
        address.windowSeconds,
        token.max,
        token.windowSeconds,
        randomUUID(),
      );
      if (typeof reply !== 'number' || !Number.isSafeInteger(reply) || reply < 0)
        throw new PublicBookingLimiterError();
      return reply === 0 ? { ok: true } : { ok: false, retryAfter: reply };
    } catch {
      throw new PublicBookingLimiterError(); // Drop driver details, which may quote Redis keys.
    }
  }
}
