// Core per-account send limiter (S2-14c; CLAUDE.md invariant 6). Q-01 is open: the gateway's
// conservative defaults, overrides may only tighten. One Lua script on the Redis clock (TIME): rolling
// hour/day ceilings, reminder + campaign ("bulk") at most 70 % of each, a gap plus jitter before the
// next start. Over a limit nothing is recorded and the job waits (it is not refused by the gateway).
import type { Redis } from 'ioredis';
import { z } from 'zod';

export const CORE_SEND_LIMITS = Object.freeze({
  sendsPerHour: 20,
  sendsPerDay: 150,
  minGapMs: 5_000,
  jitterMs: 5_000,
});
export type CoreSendLimits = { readonly [K in keyof typeof CORE_SEND_LIMITS]: number };
/** Reminder + campaign share of a ceiling (owner, #63 3a): 14/hour, 105/day by default. */
export const bulkCeiling = (n: number) => Math.floor((n * 7) / 10);
/** `manual` → `send`; `reminder` / `campaign` → `bulk`. */
export type SendKind = 'send' | 'bulk';

const { sendsPerHour, sendsPerDay, minGapMs, jitterMs } = CORE_SEND_LIMITS;
const ceiling = (max: number) => z.int().min(1).max(max);
const spacing = (min: number) =>
  z
    .int()
    .min(min)
    .max(2 ** 31 - 1);
const overridesSchema = z.strictObject({
  sendsPerHour: ceiling(sendsPerHour).optional(),
  sendsPerDay: ceiling(sendsPerDay).optional(),
  minGapMs: spacing(minGapMs).optional(),
  jitterMs: spacing(jitterMs).optional(),
});

/** Defaults with tighter overrides; an unknown key, a non-integer, < 1 or a looser value (a ceiling
 * up, a spacing down) is a RangeError. */
export function resolveCoreSendLimits(overrides: Partial<CoreSendLimits> = {}): CoreSendLimits {
  const parsed = overridesSchema.safeParse(overrides);
  if (!parsed.success) throw new RangeError('send limits may only be tightened');
  const set = Object.entries(parsed.data).filter(([, value]) => value !== undefined);
  return Object.freeze({ ...CORE_SEND_LIMITS, ...Object.fromEntries(set) });
}

const HOUR_MS = 3_600_000;
// KEYS: all, bulk, next. ARGV: member, bulk (0|1), perHour, perDay, bulkHour, bulkDay, gap, ttl.
// {allWait, bulkWait} in ms (nothing recorded), or {0, 0} once the member is reserved. allWait: the
// gap and the account's own ceilings (every kind waits); bulkWait: the bulk share (bulk only).
const RESERVE_SCRIPT = `local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local function over(key, limit, window)
  local from = '(' .. (now - window)
  local count = redis.call('ZCOUNT', key, from, '+inf')
  if count < limit then return 0 end
  local e = redis.call('ZRANGEBYSCORE', key, from, '+inf', 'WITHSCORES', 'LIMIT', count - limit, 1)
  return e[2] and (e[2] + window - now) or window
end
local sets = ARGV[2] == '1' and 2 or 1
local waits = {(tonumber(redis.call('GET', KEYS[3])) or 0) - now, 0}
for i = 1, sets do
  redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', now - ${24 * HOUR_MS})
  waits[i] = math.max(waits[i], over(KEYS[i], tonumber(ARGV[i * 2 + 1]), ${HOUR_MS}),
    over(KEYS[i], tonumber(ARGV[i * 2 + 2]), ${24 * HOUR_MS}))
end
if waits[1] > 0 or waits[2] > 0 then return {math.max(waits[1], 0), waits[2]} end
for i = 1, sets do
  redis.call('ZADD', KEYS[i], now, ARGV[1])
  redis.call('PEXPIRE', KEYS[i], ARGV[8])
end
redis.call('SET', KEYS[3], now + ARGV[7], 'PX', ARGV[8])
return {0, 0}`;

function keysOf(channelAccountId: string) {
  const base = `spamkt:send-rate:${z.uuid().parse(channelAccountId).toLowerCase()}`;
  return [`${base}:all`, `${base}:bulk`, `${base}:next`] as const;
}

/** A refused reservation: `bulk` when only the bulk share is full (the caller delays that job and
 * leaves the queue to staff sends); `all` for the gap or the account's ceilings (the queue
 * waits). */
export type SendWait = { ok: false; waitMs: number; scope: 'bulk' | 'all' };

/** Reserves one send start for `member` (`<externalMessageId>:<attempt>`), or the wait in ms. */
export async function reserveSend(
  redis: Redis,
  channelAccountId: string,
  member: string,
  kind: SendKind,
  limits: CoreSendLimits,
  random: () => number = Math.random,
): Promise<{ ok: true } | SendWait> {
  const { sendsPerHour: h, sendsPerDay: d } = limits;
  const gap =
    limits.minGapMs + Math.floor(Math.min(Math.max(random(), 0), 0.9999) * limits.jitterMs);
  const args = [member, kind === 'bulk' ? 1 : 0, h, d, bulkCeiling(h), bulkCeiling(d), gap];
  const keys = keysOf(channelAccountId);
  const reply = await redis.eval(RESERVE_SCRIPT, 3, ...keys, ...args, 25 * HOUR_MS);
  const [all = 0, bulk = 0] = (reply as unknown[]).map(Number);
  if (bulk > all) return { ok: false, waitMs: bulk, scope: 'bulk' };
  return all > 0 ? { ok: false, waitMs: all, scope: 'all' } : { ok: true };
}

/** Frees a reservation that was certainly not sent; the gap (`:next`) stays (conservative). */
export async function releaseSend(redis: Redis, channelAccountId: string, member: string) {
  const [all, bulk] = keysOf(channelAccountId);
  await redis.multi().zrem(all, member).zrem(bulk, member).exec();
}
