// S15-12d (A15, A16, Q-49 (b); CLAUDE.md invariant 6): the send spacing and the not-yet-friend
// campaign quota are keyed by Zalo account, never by branch. One account shared by Q.1 and Q.3 has a
// single budget (the limiter takes no branch); two accounts are independent. Runs on the Compose
// Valkey like send-rate.test.ts: random account UUIDs, keys deleted after every test.
import { FRIEND_LIMIT, UNFRIENDED_LIMIT, ZALO_SEND_LIMITS } from '@spamkt/shared';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  CORE_SEND_LIMITS,
  reserveCampaignQuota,
  reserveSend,
} from '../../src/modules/chat/send/send-rate.js';

const redis = new Redis({
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
});
redis.on('error', () => {
  /* Awaited commands report failures. */
});
const accounts: string[] = [];
const keysOf = (account: string) =>
  ['all', 'bulk', 'next', 'all:campaign'].map((k) => `spamkt:send-rate:${account}:${k}`);
const campaignKeyOf = (account: string) => `spamkt:send-rate:${account}:all:campaign`;
afterEach(async () => {
  const keys = accounts.splice(0).flatMap(keysOf);
  if (keys.length) await redis.del(...keys);
});
afterAll(() => redis.disconnect());

const HOUR = 3_600_000;
const account = () => {
  const id = uuidv7();
  accounts.push(id);
  return id;
};
async function redisNow(): Promise<number> {
  const [seconds, micros] = await redis.time();
  return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
}
// Neither limiter takes a campaign or a branch: the campaign is only a label inside the member.
type Campaign = 'q1-campaign' | 'q3-campaign';
const member = (campaign: Campaign) => `${campaign}-${uuidv7()}:0`;
const send = (id: string, campaign: Campaign) =>
  reserveSend(redis, id, member(campaign), CORE_SEND_LIMITS, () => 0);
const quota = (id: string, campaign: Campaign) =>
  reserveCampaignQuota(redis, id, member(campaign), true);
/** A refused result whose wait ends `window` ms after `from`, measured just now (±50 ms). */
async function expectWait(
  result: { ok: true } | { ok: false; waitMs: number },
  from: number,
  window: number,
) {
  expect(result.ok).toBe(false);
  const expected = from + window - (await redisNow());
  const waitMs = result.ok ? 0 : result.waitMs;
  expect(waitMs).toBeGreaterThanOrEqual(expected - 50);
  expect(waitMs).toBeLessThanOrEqual(expected + 50);
}

describe('send limits are per Zalo account (A16, Q-49 (b))', () => {
  it('pins the A16 constants and the not-yet-friend quota', () => {
    expect(ZALO_SEND_LIMITS.minGapMs).toBe(2_000);
    expect(ZALO_SEND_LIMITS.jitterMs).toBe(1_000);
    expect(ZALO_SEND_LIMITS.lookupsPerHour).toBe(30);
    for (const k of ['sendsPerHour', 'sendsPerDay', 'perHour', 'perDay'])
      expect(ZALO_SEND_LIMITS).not.toHaveProperty(k);
    expect(UNFRIENDED_LIMIT).toEqual({ perHour: 12, perDay: 100_000, minGapMs: 300_000 });
  });

  it('a fresh account: the first send and the first quota pass at once', async () => {
    const id = account();
    expect(await send(id, 'q1-campaign')).toEqual({ ok: true });
    expect(await quota(id, 'q1-campaign')).toEqual({ ok: true });
  });

  it('one account shared by Q.1 and Q.3: the Q.3 send waits the gap after the Q.1 send', async () => {
    const shared = account();
    const before = await redisNow();
    expect(await send(shared, 'q1-campaign')).toEqual({ ok: true });
    const q3 = await send(shared, 'q3-campaign');
    expect(q3.ok ? undefined : q3.scope).toBe('all');
    // The gap starts at the Q.1 reservation (at or after `before`), so the wait is at least this.
    await expectWait(q3, before, ZALO_SEND_LIMITS.minGapMs);
    expect(q3.ok ? 0 : q3.waitMs).toBeGreaterThan(ZALO_SEND_LIMITS.minGapMs - 200);
  });

  it('two accounts: a send on R right after one on S does not wait', async () => {
    const s = account();
    const r = account();
    expect(await send(s, 'q1-campaign')).toEqual({ ok: true });
    expect(await send(r, 'q3-campaign')).toEqual({ ok: true });
    expect((await send(s, 'q3-campaign')).ok).toBe(false); // S itself is still inside its gap
  });

  it('quota on a shared account: 138 friends across both campaigns pass, the 139th waits; R is untouched', async () => {
    const s = account();
    const r = account();
    for (let i = 0; i < FRIEND_LIMIT.perHour; i++)
      expect(await quota(s, i % 2 ? 'q3-campaign' : 'q1-campaign')).toEqual({ ok: true });
    const [, oldest] = await redis.zrange(campaignKeyOf(s), '0', '0', 'WITHSCORES');
    await expectWait(await quota(s, 'q3-campaign'), Number(oldest), HOUR);
    expect(await redis.zcard(campaignKeyOf(s))).toBe(FRIEND_LIMIT.perHour);
    expect(await quota(r, 'q1-campaign')).toEqual({ ok: true });
  });
});
