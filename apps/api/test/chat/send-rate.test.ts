// S2-14c, A16 (S15-13b): the core per-account send limiter on the Compose Valkey (CLAUDE.md
// invariant 6). Past reservations are seeded with ZADD at scores relative to the Redis clock (TIME),
// never by sleeping. Random account UUIDs isolate runs; the keys of each account are deleted after
// every test (no KEYS, no FLUSH).
import { FRIEND_LIMIT, UNFRIENDED_LIMIT } from '@spamkt/shared';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  CORE_SEND_LIMITS,
  type CoreSendLimits,
  releaseSend,
  releaseCampaignQuota,
  reserveCampaignQuota,
  reserveSend,
  resolveCoreSendLimits,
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
type SetName = 'all' | 'bulk' | 'all:campaign' | 'all:campaign:stranger';
const accounts: string[] = [];
const key = (account: string, k: SetName | 'next') => `spamkt:send-rate:${account}:${k}`;
const keysOf = (account: string) =>
  (['all', 'bulk', 'next', 'all:campaign', 'all:campaign:stranger'] as const).map((k) =>
    key(account, k),
  );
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
async function seed(id: string, set: SetName, count: number, oldestAgo: number, tag = '') {
  const now = await redisNow();
  const oldest = now - oldestAgo;
  const args = Array.from({ length: count }, (_, i) => [
    oldest + i * 1000,
    `seed-${tag}${set}-${i}`,
  ]);
  if (count) await redis.zadd(key(id, set), ...args.flat());
  return oldest;
}
const reserve = (id: string, limits: CoreSendLimits = L, random = () => 0) =>
  reserveSend(redis, id, `${uuidv7()}:0`, limits, random);
/** `waitMs` is the time left for an entry at `oldest` to leave a `window`, measured just now. */
async function expectWaitMs(waitMs: number, oldest: number, window: number) {
  const expected = oldest + window - (await redisNow());
  expect(waitMs).toBeGreaterThanOrEqual(expected - 50);
  expect(waitMs).toBeLessThanOrEqual(expected + 50);
}
async function expectWait(
  result: Awaited<ReturnType<typeof reserve>>,
  oldest: number,
  window: number,
) {
  expect(result.ok).toBe(false);
  expect(result.ok ? undefined : result.scope).toBe('all');
  await expectWaitMs(result.ok ? 0 : result.waitMs, oldest, window);
}

describe('reserveSend: no general ceiling by default (A16)', () => {
  it('old :all / :bulk members no longer block, and nothing is added to them', async () => {
    const id = account();
    await seed(id, 'all', 20, 30 * 60_000, 'hour-');
    await seed(id, 'all', 150, 3 * HOUR, 'day-');
    await seed(id, 'bulk', 105, 3 * HOUR);
    const all = await redis.zcard(key(id, 'all'));
    expect(all).toBe(170);
    for (let i = 0; i < 25; i += 1) {
      await redis.del(key(id, 'next')); // the gap is satisfied by the test
      expect(await reserve(id)).toEqual({ ok: true });
    }
    expect(await redis.zcard(key(id, 'all'))).toBe(all);
    expect(await redis.zcard(key(id, 'bulk'))).toBe(105);
  });

  it('a fresh account writes only :next', async () => {
    const id = account();
    expect(await reserve(id)).toEqual({ ok: true });
    expect(await redis.exists(key(id, 'all'))).toBe(0);
    expect(await redis.exists(key(id, 'bulk'))).toBe(0);
    expect(await redis.exists(key(id, 'next'))).toBe(1);
  });
});

describe('reserveSend: gap and jitter', () => {
  it.each([
    [0, 2_000],
    [0.5, 2_500],
    [0.999, 2_999],
  ])('random %s: the next start waits the gap plus that jitter', async (random, gap) => {
    expect(L.minGapMs + Math.floor(random * L.jitterMs)).toBe(gap);
    const id = account();
    expect(await reserve(id, L, () => random)).toEqual({ ok: true });
    const next = await reserve(id);
    expect(next.ok).toBe(false);
    expect(next.ok ? undefined : next.scope).toBe('all');
    const waitMs = next.ok ? 0 : next.waitMs;
    expect(waitMs).toBeLessThanOrEqual(gap);
    expect(waitMs).toBeGreaterThan(gap - 100);
    expect(waitMs).toBeLessThan(3_000);
    expect(await redis.pttl(key(id, 'next'))).toBeGreaterThan(24 * HOUR);
  });

  it('the gap survives a worker restart (a second connection is refused inside it)', async () => {
    const id = account();
    expect(await reserve(id)).toEqual({ ok: true });
    const other = new Redis(connection);
    other.on('error', () => undefined);
    try {
      const next = await reserveSend(other, id, `${uuidv7()}:0`, L, () => 0);
      expect(next.ok).toBe(false);
      expect(next.ok ? undefined : next.scope).toBe('all');
    } finally {
      other.disconnect();
    }
  });

  it('a :next set 10 s ahead is waited without any ceiling', async () => {
    const id = account();
    const now = await redisNow();
    await redis.set(key(id, 'next'), now + 10_000, 'PX', 60_000);
    await expectWait(await reserve(id), now, 10_000);
  });

  it('a refused reservation records nothing', async () => {
    const id = account();
    await reserve(id);
    const before = await redis.get(key(id, 'next'));
    expect((await reserve(id)).ok).toBe(false);
    expect(await redis.get(key(id, 'next'))).toBe(before);
    expect(await redis.exists(key(id, 'all'))).toBe(0);
  });
});

describe('reserveSend: a ceiling re-imposed by an override', () => {
  it('sendsPerHour 2: the 3rd start waits until the oldest leaves the hour', async () => {
    const id = account();
    const limits = resolveCoreSendLimits({ sendsPerHour: 2 });
    for (let i = 0; i < 2; i += 1) {
      await redis.del(key(id, 'next'));
      expect(await reserve(id, limits)).toEqual({ ok: true });
    }
    await redis.del(key(id, 'next'));
    const [, oldest] = await redis.zrange(key(id, 'all'), '0', '0', 'WITHSCORES');
    await expectWait(await reserve(id, limits), Number(oldest), HOUR);
    expect(await redis.zcard(key(id, 'all'))).toBe(2);
  });

  it('sendsPerDay 3 with 3 sends 3 h ago: waits until the oldest leaves the day', async () => {
    const id = account();
    const oldest = await seed(id, 'all', 3, 3 * HOUR);
    await expectWait(await reserve(id, resolveCoreSendLimits({ sendsPerDay: 3 })), oldest, DAY);
  });
});

describe('reserveCampaignQuota', () => {
  const quota = (id: string, friend = true) =>
    reserveCampaignQuota(redis, id, `${uuidv7()}:0`, friend);

  it('spaces strangers 5 minutes apart and never holds friends back', async () => {
    const id = account();
    const oldest = await seed(id, 'all:campaign:stranger', 1, 60_000);
    const result = await quota(id, false);
    expect(result.ok).toBe(false);
    await expectWaitMs(result.ok ? 0 : result.waitMs, oldest, 5 * 60_000);
    expect(await quota(id)).toEqual({ ok: true });
    expect(await quota(id)).toEqual({ ok: true });
  });

  it('a released stranger gives the turn back; the same member may reserve again', async () => {
    const id = account();
    const member = `${uuidv7()}:0`;
    expect(await reserveCampaignQuota(redis, id, member, false)).toEqual({ ok: true });
    expect(await reserveCampaignQuota(redis, id, member, false)).toEqual({ ok: true });
    expect((await quota(id, false)).ok).toBe(false);
    await releaseCampaignQuota(redis, id, member);
    expect(await quota(id, false)).toEqual({ ok: true });
  });

  it('a retry waits for its turn after a later stranger, then moves its slot', async () => {
    const id = account();
    const mine = `${uuidv7()}:0`;
    const now = await redisNow();
    const set = key(id, 'all:campaign:stranger');
    await redis.zadd(set, now - 6 * 60_000, mine, now - 60_000, 'other:0');
    const result = await reserveCampaignQuota(redis, id, mine, false);
    expect(result.ok).toBe(false);
    await expectWaitMs(result.ok ? 0 : result.waitMs, now - 60_000, 5 * 60_000);
    expect(Number(await redis.zscore(set, mine))).toBe(now - 6 * 60_000); // kept its place
    await redis.zadd(set, now - 6 * 60_000, 'other:0');
    expect(await reserveCampaignQuota(redis, id, mine, false)).toEqual({ ok: true });
    expect(Number(await redis.zscore(set, mine))).toBeGreaterThanOrEqual(now);
    expect((await quota(id, false)).ok).toBe(false); // the next stranger waits after the retry
  });

  it('is 138 friends and 12 strangers an hour, and no daily cap', () => {
    expect(FRIEND_LIMIT).toEqual({ perHour: 138, perDay: 100_000 });
    expect(UNFRIENDED_LIMIT).toEqual({ perHour: 12, perDay: 100_000, minGapMs: 300_000 });
  });

  it.each([
    // [name, seeded in all:campaign, oldest ago, window that blocks (null: reserved)]
    ['138 in the hour', 138, 30 * 60_000, HOUR],
    ['137 in the hour', 137, 30 * 60_000, null],
    ['150 over the last day, none in the hour', 150, 3 * HOUR, null],
  ] as const)('%s', async (_name, count, ago, blocks) => {
    const id = account();
    const oldest = await seed(id, 'all:campaign', count, ago);
    const result = await quota(id);
    if (blocks === null) expect(result).toEqual({ ok: true });
    else {
      expect(result.ok).toBe(false);
      await expectWaitMs(result.ok ? 0 : result.waitMs, oldest, blocks);
    }
  });

  it('is decided by all:campaign alone, whatever :all and :bulk hold', async () => {
    const id = account();
    await seed(id, 'all', 150, 30 * 60_000);
    await seed(id, 'bulk', 105, 30 * 60_000);
    await seed(id, 'all:campaign', 137, 30 * 60_000);
    expect(await quota(id)).toEqual({ ok: true }); // the 138th in the hour
    expect((await quota(id)).ok).toBe(false); // the 139th
  });
});

describe('releaseSend', () => {
  it('frees the slot under a re-imposed ceiling and clears :all and :bulk', async () => {
    const id = account();
    const limits = resolveCoreSendLimits({ sendsPerHour: 20 });
    await seed(id, 'all', 19, 30 * 60_000);
    const member = `${uuidv7()}:0`;
    expect(await reserveSend(redis, id, member, limits, () => 0)).toEqual({ ok: true });
    await redis.zadd(key(id, 'bulk'), await redisNow(), member); // a pre-A16 bulk reservation
    await redis.del(key(id, 'next'));
    expect((await reserve(id, limits)).ok).toBe(false); // 20 in the hour
    await releaseSend(redis, id, member);
    expect(await redis.zscore(key(id, 'all'), member)).toBeNull();
    expect(await redis.zscore(key(id, 'bulk'), member)).toBeNull();
    expect(await reserve(id, limits)).toEqual({ ok: true });
  });

  it('refuses an account id that is not a UUID before building keys', async () => {
    await expect(reserveSend(redis, 'acct-1', 'm:0', L)).rejects.toThrow();
    await expect(releaseSend(redis, '*', 'm:0')).rejects.toThrow();
  });
});

describe('resolveCoreSendLimits (A16)', () => {
  it('defaults to the shared spacing and no ceiling', () => {
    expect(resolveCoreSendLimits()).toEqual({ minGapMs: 2_000, jitterMs: 1_000 });
  });

  it.each<[Partial<CoreSendLimits>]>([
    [{ sendsPerHour: 1_000, sendsPerDay: 1 }],
    [{ minGapMs: 5_000 }],
  ])('accepts %j', (overrides) => {
    expect(resolveCoreSendLimits(overrides)).toEqual({ ...CORE_SEND_LIMITS, ...overrides });
  });

  it.each<[Record<string, number>]>([
    [{ sendsPerHour: 0 }],
    [{ sendsPerDay: 1_001 }],
    [{ minGapMs: 1_999 }],
    [{ jitterMs: 999 }],
    [{ sendsPerHour: 1.5 }],
    [{ sendsPerHour: Number.NaN }],
    [{ perHour: 10 }],
  ])('refuses %j', (overrides) => {
    expect(() => resolveCoreSendLimits(overrides as Partial<CoreSendLimits>)).toThrow(RangeError);
  });
});
