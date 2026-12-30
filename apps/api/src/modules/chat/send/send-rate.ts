// Core per-account send limiter (S2-14c; A16, S15-13; CLAUDE.md invariant 6). One Lua script on
// the Redis clock (TIME): every send start is spaced `minGapMs` plus a random [0, jitterMs) after
// the previous one (`:next`). There is no hour/day ceiling and no campaign share by default; an
// override may re-impose `sendsPerHour` / `sendsPerDay` (rolling, in `:all`). The `:all` / `:bulk`
// keys are kept (never deleted) for compatibility; old members there no longer block. Over a limit
// nothing is recorded and the job waits (it is not refused by the gateway).
import { FRIEND_LIMIT, UNFRIENDED_LIMIT, ZALO_SEND_LIMITS } from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { z } from 'zod';

export type CoreSendLimits = {
  readonly minGapMs: number;
  readonly jitterMs: number;
  readonly sendsPerHour?: number;
  readonly sendsPerDay?: number;
};
export const CORE_SEND_LIMITS: CoreSendLimits = Object.freeze({
  minGapMs: ZALO_SEND_LIMITS.minGapMs,
  jitterMs: ZALO_SEND_LIMITS.jitterMs,
});

const ceiling = z.int().min(1).max(ZALO_SEND_LIMITS.maxCeiling);
const spacing = (min: number) =>
  z
    .int()
    .min(min)
    .max(2 ** 31 - 1);
const overridesSchema = z.strictObject({
  sendsPerHour: ceiling.optional(),
  sendsPerDay: ceiling.optional(),
  minGapMs: spacing(ZALO_SEND_LIMITS.minGapMs).optional(),
  jitterMs: spacing(ZALO_SEND_LIMITS.jitterMs).optional(),
});

/** Defaults with overrides: a spacing may only grow, a ceiling (absent by default) is an integer in
 * [1, ZALO_SEND_LIMITS.maxCeiling]; an unknown key or any other value is a RangeError. */
export function resolveCoreSendLimits(overrides: Partial<CoreSendLimits> = {}): CoreSendLimits {
  const parsed = overridesSchema.safeParse(overrides);
  if (!parsed.success) throw new RangeError('send limits may only be tightened');
  const set = Object.entries(parsed.data).filter(([, value]) => value !== undefined);
  return Object.freeze({ ...CORE_SEND_LIMITS, ...Object.fromEntries(set) });
}

const HOUR_MS = 3_600_000;
// KEYS: all, next. ARGV: member, perHour or '', perDay or '', gap, ttl. The wait in ms (nothing
// recorded), or 0 once the start is reserved. Without a ceiling `:all` is neither read nor written.
const RESERVE_SCRIPT = `local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local function over(limit, window)
  local from = '(' .. (now - window)
  local count = redis.call('ZCOUNT', KEYS[1], from, '+inf')
  if count < limit then return 0 end
  local e = redis.call('ZRANGEBYSCORE', KEYS[1], from, '+inf', 'WITHSCORES', 'LIMIT', count - limit, 1)
  return e[2] and (e[2] + window - now) or window
end
local wait = (tonumber(redis.call('GET', KEYS[2])) or 0) - now
local capped = ARGV[2] ~= '' or ARGV[3] ~= ''
if capped then
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - ${24 * HOUR_MS})
  if ARGV[2] ~= '' then wait = math.max(wait, over(tonumber(ARGV[2]), ${HOUR_MS})) end
  if ARGV[3] ~= '' then wait = math.max(wait, over(tonumber(ARGV[3]), ${24 * HOUR_MS})) end
end
if wait > 0 then return wait end
if capped then
  redis.call('ZADD', KEYS[1], now, ARGV[1])
  redis.call('PEXPIRE', KEYS[1], ARGV[5])
end
redis.call('SET', KEYS[2], now + ARGV[4], 'PX', ARGV[5])
return 0`;

function keysOf(channelAccountId: string) {
  const base = `spamkt:send-rate:${z.uuid().parse(channelAccountId).toLowerCase()}`;
  return [`${base}:all`, `${base}:bulk`, `${base}:next`] as const;
}

/** A refused reservation. The limiter itself only answers `all` (the gap or an override ceiling:
 * the queue waits); `bulk` is the processor's campaign retry wait (that job alone is delayed). */
export type SendWait = { ok: false; waitMs: number; scope: 'bulk' | 'all' };

/** Reserves one send start for `member` (`<externalMessageId>:<attempt>`), or the wait in ms. */
export async function reserveSend(
  redis: Redis,
  channelAccountId: string,
  member: string,
  limits: CoreSendLimits,
  random: () => number = Math.random,
): Promise<{ ok: true } | SendWait> {
  const gap =
    limits.minGapMs + Math.floor(Math.min(Math.max(random(), 0), 0.9999) * limits.jitterMs);
  const [all, , next] = keysOf(channelAccountId);
  const reply = await redis.eval(
    RESERVE_SCRIPT,
    2,
    all,
    next,
    member,
    limits.sendsPerHour ?? '',
    limits.sendsPerDay ?? '',
    gap,
    25 * HOUR_MS,
  );
  const waitMs = Number(reply);
  return waitMs > 0 ? { ok: false, waitMs, scope: 'all' } : { ok: true };
}

/** Frees a reservation that was certainly not sent; the gap (`:next`) stays (conservative). */
export async function releaseSend(redis: Redis, channelAccountId: string, member: string) {
  const [all, bulk] = keysOf(channelAccountId);
  await redis.multi().zrem(all, member).zrem(bulk, member).exec();
}

// S6-09c (erd.md decision 43; owner 30/12/2026): the quota of campaign sends on one account, on the
// Redis clock like RESERVE_SCRIPT, one set for friends and one for strangers. KEYS: the set. ARGV:
// member, perHour, perDay, ttl, gap after the previous member (0: none). The wait in ms (nothing
// recorded), or 0 once the member is reserved. A member already there (a retry) moves to now: it is
// measured against the others only, and keeps its old place when it must wait.
const CAMPAIGN_QUOTA_SCRIPT = `local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local function over(limit, window)
  local from = '(' .. (now - window)
  local count = redis.call('ZCOUNT', KEYS[1], from, '+inf')
  if count < limit then return 0 end
  local e = redis.call('ZRANGEBYSCORE', KEYS[1], from, '+inf', 'WITHSCORES', 'LIMIT', count - limit, 1)
  return e[2] and (e[2] + window - now) or window
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - ${24 * HOUR_MS})
local own = redis.call('ZSCORE', KEYS[1], ARGV[1])
if own then redis.call('ZREM', KEYS[1], ARGV[1]) end
local wait = math.max(over(tonumber(ARGV[2]), ${HOUR_MS}), over(tonumber(ARGV[3]), ${24 * HOUR_MS}))
local last = redis.call('ZRANGE', KEYS[1], -1, -1, 'WITHSCORES')
if last[2] then wait = math.max(wait, last[2] + ARGV[5] - now) end
if wait > 0 then
  if own then redis.call('ZADD', KEYS[1], own, ARGV[1]) end
  return wait
end
redis.call('ZADD', KEYS[1], now, ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return 0`;

const campaignKeyOf = (channelAccountId: string, friend: boolean) =>
  `${keysOf(channelAccountId)[0]}:campaign${friend ? '' : ':stranger'}`;

/** Reserves one campaign send for `member` under FRIEND_LIMIT, or UNFRIENDED_LIMIT (which also spaces
 * strangers minGapMs apart, however late the feed's jobs run), or the wait in ms. */
export async function reserveCampaignQuota(
  redis: Redis,
  channelAccountId: string,
  member: string,
  friend: boolean,
): Promise<{ ok: true } | { ok: false; waitMs: number }> {
  const { perHour, perDay } = friend ? FRIEND_LIMIT : UNFRIENDED_LIMIT;
  const key = campaignKeyOf(channelAccountId, friend);
  const reply = await redis.eval(
    CAMPAIGN_QUOTA_SCRIPT,
    1,
    key,
    member,
    perHour,
    perDay,
    25 * HOUR_MS,
    friend ? 0 : UNFRIENDED_LIMIT.minGapMs,
  );
  const waitMs = Number(reply);
  return waitMs > 0 ? { ok: false, waitMs } : { ok: true };
}

/** Frees a campaign quota reservation that was certainly not sent. */
export async function releaseCampaignQuota(redis: Redis, channelAccountId: string, member: string) {
  await redis
    .multi()
    .zrem(campaignKeyOf(channelAccountId, true), member)
    .zrem(campaignKeyOf(channelAccountId, false), member)
    .exec();
}
