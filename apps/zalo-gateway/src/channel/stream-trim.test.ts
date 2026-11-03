import { randomUUID } from 'node:crypto';
import { zaloEventsStreamKey, zaloGatewayGroup } from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectRedis } from '../stream.js';
import {
  redisTrimClient,
  StreamTrimmer,
  trimAccountStream,
  type TrimClient,
  type TrimResult,
} from './stream-trim.js';

const ok: TrimResult = { trimmed: 0, reason: 'ok', minId: null };
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function harness(trim = vi.fn<TrimClient['trim']>(async () => ok)) {
  let timer: (() => void) | null = null;
  const delays: number[] = [];
  const unref = vi.fn();
  const scheduler = {
    setTimeout: vi.fn((fn: () => void, ms: number) => {
      timer = fn;
      delays.push(ms);
      return { unref };
    }),
    clearTimeout: vi.fn(() => {
      timer = null;
    }),
  };
  const onError = vi.fn();
  const trimmer = new StreamTrimmer({
    client: { trim },
    channelAccountId: randomUUID(),
    minAgeMs: 1,
    everyMs: 10,
    scheduler,
    onError,
  });
  return {
    trimmer,
    trim,
    scheduler,
    unref,
    delays,
    onError,
    fire: () => {
      const fn = timer;
      timer = null;
      fn?.();
    },
  };
}

describe('stream trim in memory', () => {
  it('validates scope and age before touching the client', async () => {
    const trim = vi.fn<TrimClient['trim']>(async () => ok);
    const id = randomUUID();
    expect(() => trimAccountStream({ trim }, 'dead', 1)).toThrow(TypeError);
    for (const age of [0, 1.5, -1, 2 ** 31])
      expect(() => trimAccountStream({ trim }, id, age)).toThrow(RangeError);
    expect(trim).not.toHaveBeenCalled();
    await trimAccountStream({ trim }, id.toUpperCase(), 1);
    expect(trim).toHaveBeenCalledExactlyOnceWith(`zalo:events:${id}`, 1, [`gateway:${id}`, 'core']);
  });
  it('delays the first run, repeats after completion, and unrefs the timer', async () => {
    const t = harness();
    t.trimmer.start();
    t.trimmer.start();
    expect(t.trim).not.toHaveBeenCalled();
    expect(t.scheduler.setTimeout).toHaveBeenCalledTimes(1);
    expect(t.scheduler.setTimeout.mock.calls[0]?.[1]).toBe(10);
    expect(t.delays).toEqual([10]);
    expect(t.unref).toHaveBeenCalledOnce();
    t.fire();
    await settle();
    expect(t.trim).toHaveBeenCalledOnce();
    t.fire();
    await settle();
    expect(t.trim).toHaveBeenCalledTimes(2);
    await t.trimmer.stop();
  });
  it('never overlaps and stop awaits the in-flight run and prevents future runs', async () => {
    let release!: (r: TrimResult) => void;
    const t = harness(
      vi.fn(
        () =>
          new Promise<TrimResult>((r) => {
            release = r;
          }),
      ),
    );
    t.trimmer.start();
    t.fire();
    t.fire();
    expect(t.trim).toHaveBeenCalledOnce();
    let stopped = false;
    const stop = t.trimmer.stop().then(() => {
      stopped = true;
    });
    await settle();
    expect(stopped).toBe(false);
    release(ok);
    await stop;
    t.fire();
    expect(t.trim).toHaveBeenCalledOnce();
    expect(() => t.trimmer.start()).toThrow('stopped');
  });
  it('reports rejection, swallows hook errors, and continues scheduling', async () => {
    const t = harness();
    t.trim.mockRejectedValueOnce(new Error('down'));
    t.onError.mockImplementation(() => {
      throw new Error('hook');
    });
    t.trimmer.start();
    t.fire();
    await settle();
    expect(t.onError).toHaveBeenCalledExactlyOnceWith('stream_trim_failed');
    t.fire();
    await settle();
    expect(t.trim).toHaveBeenCalledTimes(2);
    await t.trimmer.stop();
    t.fire();
    expect(t.trim).toHaveBeenCalledTimes(2);
  });
  it.each([
    [0, 'ok'],
    [-1, 'ok', null],
    [1.5, 'ok', null],
    [0, 'bad', null],
    [0, 'ok', 'bad'],
  ])('rejects malformed Redis replies without including them', async (...reply) => {
    const redis = { eval: vi.fn(async () => reply) } as unknown as Redis;
    await expect(redisTrimClient(redis).trim('key', 1, [])).rejects.toThrow(
      'unexpected trim reply',
    );
  });
  it.each([null, false, '123-18446744073709551615'])('parses a valid minId %s', async (minId) => {
    const redis = { eval: vi.fn(async () => [0, 'ok', minId]) } as unknown as Redis;
    expect(await redisTrimClient(redis).trim('key', 1, [])).toEqual({
      ...ok,
      minId: minId || null,
    });
  });
});

describe('stream trim against Redis', () => {
  let redis: Redis;
  const keys: string[] = [];
  beforeAll(async () => {
    const {
      REDIS_HOST = 'redis',
      REDIS_PORT = '6379',
      REDIS_PASSWORD = '',
      REDIS_DB = '0',
    } = process.env;
    const auth = REDIS_PASSWORD ? `:${encodeURIComponent(REDIS_PASSWORD)}@` : '';
    redis = await connectRedis(`redis://${auth}${REDIS_HOST}:${REDIS_PORT}/${REDIS_DB}`, {
      readyTimeoutMs: 3000,
    });
  }, 10_000);
  afterAll(async () => {
    if (!redis) return;
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  });
  async function fixture(count = 5, age = 100_000, core = true, third = false) {
    const id = randomUUID();
    const key = zaloEventsStreamKey(id);
    keys.push(key);
    const [sec, usec] = await redis.time();
    const ms = Number(sec) * 1000 + Math.floor(Number(usec) / 1000) - age;
    const ids = Array.from({ length: count }, (_, i) => `${ms}-${i + 1}`);
    for (const entry of ids) await redis.xadd(key, entry, 'value', entry);
    const groups = [zaloGatewayGroup(id), ...(core ? ['core'] : []), ...(third ? ['ad-hoc'] : [])];
    for (const group of groups) await redis.xgroup('CREATE', key, group, '0');
    const read = async (group: string, n = count) => {
      const result = (await redis.xreadgroup(
        'GROUP',
        group,
        'reader',
        'COUNT',
        n,
        'STREAMS',
        key,
        '>',
      )) as [string, [string, string[]][]][] | null;
      return (result?.[0]?.[1] ?? []).map(([entry]) => entry);
    };
    const ack = async (group: string, entries: string[]) => {
      if (entries.length) await redis.xack(key, group, ...entries);
    };
    const trim = () => trimAccountStream(redisTrimClient(redis), id, 1000);
    return { id, key, ids, groups, read, ack, trim };
  }
  it('keeps core pending P and later entries, including claimable fields; second trim is empty', async () => {
    const t = await fixture();
    for (const g of t.groups) await t.read(g);
    await t.ack(t.groups[0]!, t.ids);
    await t.ack(
      'core',
      t.ids.filter((_, i) => i !== 2),
    );
    expect(await t.trim()).toEqual({ trimmed: 2, reason: 'ok', minId: t.ids[2] });
    expect((await redis.xrange(t.key, '-', '+')).map(([id]) => id)).toEqual(t.ids.slice(2));
    expect(await redis.xclaim(t.key, 'core', 'recovered', 0, t.ids[2]!)).toEqual([
      [t.ids[2], ['value', t.ids[2]]],
    ]);
    expect((await t.trim()).trimmed).toBe(0);
  });
  it('requires core and leaves length unchanged', async () => {
    const t = await fixture(5, 100_000, false);
    expect(await t.trim()).toEqual({ trimmed: 0, reason: 'missing_group', minId: null });
    expect(await redis.xlen(t.key)).toBe(5);
  });
  it('keeps every unread entry above a lagging last-delivered-id', async () => {
    const t = await fixture();
    await t.ack(t.groups[0]!, await t.read(t.groups[0]!));
    await t.ack('core', await t.read('core', 2));
    expect((await t.trim()).minId).toBe(t.ids[1]);
    expect((await redis.xrange(t.key, '-', '+')).map(([id]) => id)).toEqual(t.ids.slice(1));
  });
  it('respects pending entries in an ad-hoc third group', async () => {
    const t = await fixture(5, 100_000, true, true);
    for (const g of t.groups) {
      await t.read(g);
      await t.ack(g, g === 'ad-hoc' ? t.ids.slice(1) : t.ids);
    }
    expect((await t.trim()).minId).toBe(t.ids[0]);
    expect(await redis.xlen(t.key)).toBe(5);
  });
  it('retains young entries even when all groups acked', async () => {
    const t = await fixture(5, 0);
    for (const g of t.groups) await t.ack(g, await t.read(g));
    expect((await trimAccountStream(redisTrimClient(redis), t.id, 60_000)).trimmed).toBe(0);
    expect(await redis.xlen(t.key)).toBe(5);
  });
  it('seeded read/ack walk always retains all pending and unread entries', async () => {
    const t = await fixture(200, 100_000, true, true);
    let seed = 0x51a06b;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    const state = t.groups.map(() => ({ delivered: -1, pending: new Set<string>() }));
    for (let step = 0; step < 100; step++) {
      const g = random(3);
      const s = state[g]!;
      if (random(2) === 0) {
        const ids = await t.read(t.groups[g]!, 1 + random(10));
        for (const id of ids) {
          s.pending.add(id);
          s.delivered = t.ids.indexOf(id);
        }
      } else {
        const ids = [...s.pending].filter(() => random(3) === 0);
        await t.ack(t.groups[g]!, ids);
        for (const id of ids) s.pending.delete(id);
      }
      await t.trim();
      for (let i = 0; i < state.length; i++) {
        const current = state[i]!;
        const pel = (await redis.xpending(t.key, t.groups[i]!, '-', '+', 200)) as [
          string,
          string,
          number,
          number,
        ][];
        expect(pel.map(([id]) => id).sort()).toEqual([...current.pending].sort());
        const protectedIds = new Set([...current.pending, ...t.ids.slice(current.delivered + 1)]);
        for (const id of protectedIds)
          expect(await redis.xrange(t.key, id, id)).toEqual([[id, ['value', id]]]);
      }
    }
  });
  it('does not create a missing stream', async () => {
    const id = randomUUID();
    const key = zaloEventsStreamKey(id);
    keys.push(key);
    expect(await trimAccountStream(redisTrimClient(redis), id, 1)).toEqual({
      trimmed: 0,
      reason: 'no_stream',
      minId: null,
    });
    expect(await redis.exists(key)).toBe(0);
  });
});
