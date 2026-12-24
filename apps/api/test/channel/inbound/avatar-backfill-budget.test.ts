import { describe, expect, it } from 'vitest';
import {
  AVATAR_BACKFILL_PER_HOUR,
  AVATAR_BACKFILL_PER_ACCOUNT_RUN,
  AVATAR_BACKFILL_RUN_MAX,
  takeAvatarBackfillSlot,
} from '../../../src/modules/channel/inbound/avatar-backfill.js';

const HOUR = 3_600_000;
const ACCOUNT = '0198b0f0-0000-7000-8000-000000000002';
const OTHER = '0198b0f0-0000-7000-8000-000000000003';

function fakeRedis(failIncr = false) {
  const counters = new Map<string, number>();
  const expires: [string, number][] = [];
  return {
    counters,
    expires,
    incr: async (key: string) => {
      if (failIncr) throw new Error('redis down');
      const n = (counters.get(key) ?? 0) + 1;
      counters.set(key, n);
      return n;
    },
    expire: async (key: string, seconds: number) => {
      expires.push([key, seconds]);
      return 1;
    },
  };
}

describe('takeAvatarBackfillSlot (S26-02d)', () => {
  it('keeps the limits below the gateway profile cap', () => {
    expect(AVATAR_BACKFILL_PER_HOUR).toBe(5);
    expect(AVATAR_BACKFILL_PER_ACCOUNT_RUN).toBe(3);
    expect(AVATAR_BACKFILL_RUN_MAX).toBe(6);
  });

  it('allows five slots per account per hour and refuses the sixth', async () => {
    const redis = fakeRedis();
    const results: boolean[] = [];
    for (let i = 0; i < 7; i++)
      results.push(await takeAvatarBackfillSlot(redis, ACCOUNT, 10 * HOUR));
    expect(results).toEqual([true, true, true, true, true, false, false]);
  });

  it('starts a fresh budget in the next hour', async () => {
    const redis = fakeRedis();
    for (let i = 0; i < 6; i++) await takeAvatarBackfillSlot(redis, ACCOUNT, 10 * HOUR);
    expect(await takeAvatarBackfillSlot(redis, ACCOUNT, 10 * HOUR + 1000)).toBe(false);
    expect(await takeAvatarBackfillSlot(redis, ACCOUNT, 11 * HOUR)).toBe(true);
  });

  it('sets a 7200 second expiry on the first call only, on an hour-bucketed key', async () => {
    const redis = fakeRedis();
    await takeAvatarBackfillSlot(redis, ACCOUNT, 10 * HOUR + 5);
    await takeAvatarBackfillSlot(redis, ACCOUNT, 10 * HOUR + 6);
    expect(redis.expires).toEqual([[`avatar:bf:${ACCOUNT}:10`, 7200]]);
  });

  it('counts accounts separately', async () => {
    const redis = fakeRedis();
    for (let i = 0; i < 5; i++) await takeAvatarBackfillSlot(redis, ACCOUNT, 10 * HOUR);
    expect(await takeAvatarBackfillSlot(redis, ACCOUNT, 10 * HOUR)).toBe(false);
    expect(await takeAvatarBackfillSlot(redis, OTHER, 10 * HOUR)).toBe(true);
  });

  it('returns false when Redis fails', async () => {
    expect(await takeAvatarBackfillSlot(fakeRedis(true), ACCOUNT, 10 * HOUR)).toBe(false);
  });

  it('returns false when expire fails', async () => {
    const redis = fakeRedis();
    redis.expire = async () => {
      throw new Error('redis down');
    };
    expect(await takeAvatarBackfillSlot(redis, ACCOUNT, 10 * HOUR)).toBe(false);
  });
});
