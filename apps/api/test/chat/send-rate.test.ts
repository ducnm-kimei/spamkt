// S2-14c: the core per-account send limiter on the Compose Valkey (CLAUDE.md invariant 6). Past
// reservations are seeded with ZADD at scores relative to the Redis clock (TIME), never by sleeping.
// Random account UUIDs isolate runs; the three keys of each account are deleted after every test
// (no KEYS, no FLUSH).
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  bulkCeiling,
  CORE_SEND_LIMITS,
  type CoreSendLimits,
  releaseSend,
  reserveSend,
  resolveCoreSendLimits,
  type SendKind,
} from '../../src/modules/chat/send/send-rate.js';

const connection = {
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
};
const redis = new Redis(connection);
redis.on('error', () => {
  /* Awaited commands report failures. */
});
const accounts: string[] = [];
const keysOf = (account: string) =>
  ['all', 'bulk', 'next'].map((k) => `spamkt:send-rate:${account}:${k}`);
afterEach(async () => {
  const keys = accounts.splice(0).flatMap(keysOf);
  if (keys.length) await redis.del(...keys);
});
afterAll(() => redis.disconnect());

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const L: CoreSendLimits = CORE_SEND_LIMITS;
const account = () => {
  const id = uuidv7();
  accounts.push(id);
  return id;
};
async function redisNow(): Promise<number> {
  const [seconds, micros] = await redis.time();
  return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
}
/** `count` past reservations, oldest at `oldestAgo` ms before now, one second apart. */
async function seed(id: string, set: 'all' | 'bulk', count: number, oldestAgo: number) {
  const now = await redisNow();
  const oldest = now - oldestAgo;
  const args = Array.from({ length: count }, (_, i) => [oldest + i * 1000, `seed-${set}-${i}`]);
  if (count) await redis.zadd(`spamkt:send-rate:${id}:${set}`, ...args.flat());
  return oldest;
}
const reserve = (id: string, kind: SendKind = 'send', random = () => 0) =>
  reserveSend(redis, id, `${uuidv7()}:0`, kind, L, random);
/** The wait expected for an entry at `oldest` to leave a `window`, measured just now. */
async function expectWait(
  result: Awaited<ReturnType<typeof reserve>>,
  oldest: number,
  window: number,
  scope: 'all' | 'bulk',
) {
  const expected = oldest + window - (await redisNow());
  expect(result.ok).toBe(false);
  expect(result.ok ? undefined : result.scope).toBe(scope);
  const waitMs = result.ok ? 0 : result.waitMs;
  expect(waitMs).toBeGreaterThanOrEqual(expected - 50);
  expect(waitMs).toBeLessThanOrEqual(expected + 50);
}

describe('reserveSend: ceilings', () => {
  it.each([
    // [name, all-set count, bulk-set count, oldest ago, kind, window that blocks (null: reserved),
    //  scope of the wait: 'bulk' (the job is delayed alone) or 'all' (the queue waits)]
    ['19 sends in the hour', 19, 0, 30 * 60_000, 'send', null, null],
    ['20 sends in the hour', 20, 0, 30 * 60_000, 'send', HOUR, 'all'],
    ['20 sends in the hour stop bulk too', 20, 0, 30 * 60_000, 'bulk', HOUR, 'all'],
    ['150 sends in the day (none in the hour)', 150, 0, 3 * HOUR, 'send', DAY, 'all'],
    ['149 sends in the day', 149, 0, 3 * HOUR, 'send', null, null],
    ['14 bulk in the hour stop bulk', 14, 14, 30 * 60_000, 'bulk', HOUR, 'bulk'],
    ['14 bulk in the hour leave staff sends', 14, 14, 30 * 60_000, 'send', null, null],
    ['13 bulk in the hour', 13, 13, 30 * 60_000, 'bulk', null, null],
    ['105 bulk in the day stop bulk', 105, 105, 3 * HOUR, 'bulk', DAY, 'bulk'],
    ['105 bulk in the day leave staff sends', 105, 105, 3 * HOUR, 'send', null, null],
    ['entries older than a day are dropped', 150, 150, DAY + 60_000, 'bulk', null, null],
  ] as const)('%s', async (_name, all, bulk, ago, kind, blocks, scope) => {
    const id = account();
    const oldest = await seed(id, 'all', all, ago);
    await seed(id, 'bulk', bulk, ago);
    const result = await reserve(id, kind);
    if (blocks === null || scope === null) expect(result).toEqual({ ok: true });
    else await expectWait(result, oldest, blocks, scope);
  });

  it('a bulk job inside the gap waits on the queue (all), not alone', async () => {
    const id = account();
    expect(await reserve(id, 'send')).toEqual({ ok: true });
    const next = await reserve(id, 'bulk');
    expect(next.ok ? undefined : next.scope).toBe('all');
  });

  it('a staff send still reserves up to 20 per hour while bulk stopped at 14', async () => {
    const id = account();
    const bulk = Array.from({ length: 21 }, () => uuidv7());
    let reserved = 0;
    for (const [i, member] of bulk.entries()) {
      await redis.del(`spamkt:send-rate:${id}:next`); // the gap is satisfied by the test
      const r = await reserveSend(redis, id, `${member}:0`, i < 15 ? 'bulk' : 'send', L, () => 0);
      if (r.ok) reserved += 1;
      if (i === 14) expect(r.ok).toBe(false); // the 15th bulk send
    }
    expect(bulkCeiling(L.sendsPerHour)).toBe(14);
    expect(bulkCeiling(L.sendsPerDay)).toBe(105);
    expect(reserved).toBe(14 + 6); // 14 bulk, then staff sends up to 20 in all
    await redis.del(`spamkt:send-rate:${id}:next`);
    expect((await reserve(id, 'send')).ok).toBe(false); // the 21st
  });
});

describe('reserveSend: gap and jitter', () => {
  it.each([
    [0, L.minGapMs],
    [0.5, L.minGapMs + Math.floor(0.5 * L.jitterMs)],
    [0.999, L.minGapMs + Math.floor(0.999 * L.jitterMs)],
  ])('random %s: the next start waits the gap plus that jitter', async (random, gap) => {
    const id = account();
    expect(await reserve(id, 'send', () => random)).toEqual({ ok: true });
    const next = await reserve(id);
    expect(next.ok).toBe(false);
    expect(next.ok ? undefined : next.scope).toBe('all');
    const waitMs = next.ok ? 0 : next.waitMs;
    expect(waitMs).toBeLessThanOrEqual(gap);
    expect(waitMs).toBeGreaterThan(gap - 100);
    expect(waitMs).toBeLessThan(L.minGapMs + L.jitterMs);
    expect(await redis.pttl(`spamkt:send-rate:${id}:next`)).toBeGreaterThan(24 * HOUR);
    expect(await redis.pttl(`spamkt:send-rate:${id}:all`)).toBeGreaterThan(24 * HOUR);
  });

  it('a refused reservation records nothing', async () => {
    const id = account();
    await reserve(id);
    const before = await redis.zcard(`spamkt:send-rate:${id}:all`);
    expect((await reserve(id)).ok).toBe(false);
    expect(await redis.zcard(`spamkt:send-rate:${id}:all`)).toBe(before);
  });
});

describe('releaseSend', () => {
  it('frees the slot: the 21st succeeds once the gap is satisfied', async () => {
    const id = account();
    await seed(id, 'all', 19, 30 * 60_000);
    const member = `${uuidv7()}:0`;
    expect(await reserveSend(redis, id, member, 'bulk', L, () => 0)).toEqual({ ok: true });
    await redis.del(`spamkt:send-rate:${id}:next`);
    expect((await reserve(id)).ok).toBe(false); // 20 in the hour
    await releaseSend(redis, id, member);
    expect(await redis.zscore(`spamkt:send-rate:${id}:bulk`, member)).toBeNull();
    expect(await reserve(id)).toEqual({ ok: true });
  });

  it('refuses an account id that is not a UUID before building keys', async () => {
    await expect(reserveSend(redis, 'acct-1', 'm:0', 'send', L)).rejects.toThrow();
    await expect(releaseSend(redis, '*', 'm:0')).rejects.toThrow();
  });
});

describe('resolveCoreSendLimits (tighten only, Q-01 open)', () => {
  it('keeps the defaults and accepts stricter values', () => {
    expect(resolveCoreSendLimits()).toEqual({
      sendsPerHour: 20,
      sendsPerDay: 150,
      minGapMs: 5_000,
      jitterMs: 5_000,
    });
    expect(resolveCoreSendLimits({ sendsPerHour: 10, minGapMs: 8_000 })).toEqual({
      ...CORE_SEND_LIMITS,
      sendsPerHour: 10,
      minGapMs: 8_000,
    });
  });

  it.each<[Record<string, number>]>([
    [{ sendsPerHour: 30 }],
    [{ sendsPerDay: 151 }],
    [{ minGapMs: 1_000 }],
    [{ jitterMs: 0 }],
    [{ sendsPerHour: 0 }],
    [{ sendsPerHour: 1.5 }],
    [{ sendsPerHour: Number.NaN }],
    [{ perHour: 10 }],
  ])('refuses %j', (overrides) => {
    expect(() => resolveCoreSendLimits(overrides as Partial<CoreSendLimits>)).toThrow(RangeError);
  });
});
