import { randomUUID } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import {
  zaloEventsStreamKey,
  zaloGatewayGroup,
  zaloPinnedKey,
  ZALO_CORE_GROUP,
  ZALO_CORE_BOOTSTRAP_CONSUMER,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { redisRawClient } from './raw-consumer.js';
import { connectRedis, redisStreamClient, EventStreamWriter } from '../stream.js';
import {
  redisTrimClient,
  TRIM_LIMIT,
  DEFAULT_DEAD_PIN_MAX_MS,
  unpin,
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
    for (const age of [0, 1.5, -1, Number.MAX_SAFE_INTEGER + 1])
      expect(() => trimAccountStream({ trim }, id, age)).toThrow(RangeError);
    expect(trim).not.toHaveBeenCalled();
    await trimAccountStream({ trim }, id.toUpperCase(), 1);
    expect(trim).toHaveBeenCalledExactlyOnceWith(
      `zalo:events:${id}`,
      1,
      [`gateway:${id}`, 'core'],
      DEFAULT_DEAD_PIN_MAX_MS,
    );
  });
  it('validates pin max age before touching the client and accepts 2160 hours', async () => {
    const trim = vi.fn<TrimClient['trim']>(async () => ok);
    const id = randomUUID();
    for (const max of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => trimAccountStream({ trim }, id, 1, max)).toThrow(RangeError);
    }
    expect(trim).not.toHaveBeenCalled();
    const max = 2160 * 3_600_000;
    await trimAccountStream({ trim }, id, 1, max);
    expect(trim).toHaveBeenCalledWith(
      zaloEventsStreamKey(id),
      1,
      [zaloGatewayGroup(id), 'core'],
      max,
    );
  });
  it('writes dead letters with their validated account pin in one command, leaving normal events unpinned', async () => {
    const evalCommand = vi.fn(async () => '10-1');
    const xadd = vi.fn(async () => '10-2');
    const redis = { eval: evalCommand, xadd } as unknown as Redis;
    const id = randomUUID();
    const client = redisStreamClient(redis);
    const fields = [
      'channel_account_id',
      id,
      'raw_id',
      '5-18446744073709551615',
      'rejection_code',
      'schema_mismatch',
    ];
    await client.xadd('test:dead', fields);
    expect(evalCommand).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      2,
      'test:dead',
      zaloPinnedKey(id),
      '5',
      '5-18446744073709551615',
      ...fields,
    );
    expect(xadd).not.toHaveBeenCalled();
    await client.xadd(zaloEventsStreamKey(id), [
      'kind',
      'event',
      'channel_account_id',
      id,
      'raw_id',
      '5-2',
    ]);
    expect(xadd).toHaveBeenCalledOnce();
    expect(evalCommand).toHaveBeenCalledOnce();
    await expect(
      client.xadd('test:dead', [
        'channel_account_id',
        'invalid',
        'raw_id',
        '5-2',
        'rejection_code',
        'schema_mismatch',
      ]),
    ).rejects.toThrow(TypeError);
    expect(evalCommand).toHaveBeenCalledOnce();
  });
  it('validates unpin scope and raw id before calling Redis', async () => {
    const zrem = vi.fn(async () => 1);
    const redis = { zrem } as unknown as Redis;
    expect(() => unpin(redis, 'dead', '1-0')).toThrow(TypeError);
    expect(() => unpin(redis, randomUUID(), 'invalid')).toThrow(TypeError);
    expect(zrem).not.toHaveBeenCalled();
    const id = randomUUID();
    await unpin(redis, id.toUpperCase(), '1-0');
    expect(zrem).toHaveBeenCalledExactlyOnceWith(zaloPinnedKey(id), '1-0');
  });
  it('accepts a 720-hour age without applying the timer limit', async () => {
    const trim = vi.fn<TrimClient['trim']>(async () => ok);
    const id = randomUUID();
    const age = 720 * 3_600_000;
    await trimAccountStream({ trim }, id, age);
    expect(trim).toHaveBeenCalledWith(
      zaloEventsStreamKey(id),
      age,
      [zaloGatewayGroup(id), 'core'],
      DEFAULT_DEAD_PIN_MAX_MS,
    );
    const scheduled: number[] = [];
    const fires: (() => void)[] = [];
    const trimmer = new StreamTrimmer({
      client: { trim },
      channelAccountId: id,
      minAgeMs: age,
      scheduler: {
        setTimeout: (fn, ms) => {
          fires.push(fn);
          scheduled.push(ms);
          return 1;
        },
        clearTimeout: () => undefined,
      },
    });
    trimmer.start();
    expect(scheduled).toEqual([60_000]);
    fires[0]!();
    await settle();
    expect(trim).toHaveBeenCalledTimes(2);
    await trimmer.stop();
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
    await expect(
      redisTrimClient(redis).trim(zaloEventsStreamKey(randomUUID()), 1, []),
    ).rejects.toThrow('unexpected trim reply');
  });
  it.each([null, false, '123-18446744073709551615'])('parses a valid minId %s', async (minId) => {
    const redis = { eval: vi.fn(async () => [0, 'ok', minId]) } as unknown as Redis;
    expect(await redisTrimClient(redis).trim(zaloEventsStreamKey(randomUUID()), 1, [])).toEqual({
      ...ok,
      minId: minId || null,
    });
  });
});

describe('stream trim against Redis', () => {
  let redis: Redis;
  const deadKey = `test:zalo:dead:${randomUUID()}`;
  const indexKey = `test:zalo:trim:index:${randomUUID()}`;
  const keys: string[] = [deadKey, indexKey];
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
    keys.push(key, zaloPinnedKey(id));
    const [sec, usec] = await redis.time();
    const ms = Number(sec) * 1000 + Math.floor(Number(usec) / 1000) - age;
    const ids = Array.from({ length: count }, (_, i) => `${ms}-${i + 1}`);
    for (const entry of ids) await redis.xadd(key, entry, 'value', entry);
    const groups = [zaloGatewayGroup(id), ...(core ? ['core'] : []), ...(third ? ['ad-hoc'] : [])];
    if (core) await redisRawClient(redis).register(indexKey, id);
    for (const group of groups.filter((name) => name !== ZALO_CORE_GROUP)) {
      await redis.xgroup('CREATE', key, group, '0', 'MKSTREAM');
    }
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
    expect(await t.trim()).toMatchObject({ reason: 'ok', minId: t.ids[2] });
    for (const id of t.ids.slice(2))
      expect(await redis.xrange(t.key, id, id)).toEqual([[id, ['value', id]]]);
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
    for (const id of t.ids.slice(1))
      expect(await redis.xrange(t.key, id, id)).toEqual([[id, ['value', id]]]);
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
  it('retains entries not delivered to core created at $ before the entries', async () => {
    const t = await fixture(0);
    await redis.xgroup('DESTROY', t.key, 'core');
    await redis.xgroup('CREATE', t.key, 'core', '$');
    const id = `${Date.now() - 100_000}-1`;
    await redis.xadd(t.key, id, 'value', id);
    await t.ack(t.groups[0]!, await t.read(t.groups[0]!, 10));
    expect((await t.trim()).trimmed).toBe(0);
    expect(await redis.xrange(t.key, id, id)).toEqual([[id, ['value', id]]]);
  });
  it('does not mistake a never-read $ group for acknowledged history', async () => {
    const t = await fixture(1000);
    await redis.xgroup('DESTROY', t.key, 'core');
    await redis.xgroup('CREATE', t.key, 'core', '$');
    await t.ack(t.groups[0]!, await t.read(t.groups[0]!));
    expect((await t.trim()).trimmed).toBe(0);
    expect(await redis.xlen(t.key)).toBe(1000);
  });
  it('fails closed when group progress is unknown', async () => {
    const t = await fixture(1000);
    for (const g of t.groups) await t.ack(g, await t.read(g));
    await redis.xgroup('SETID', t.key, 'core', t.ids[500]!);
    expect(await t.trim()).toMatchObject({ trimmed: 0, reason: 'unknown_progress' });
    expect(await redis.xlen(t.key)).toBe(1000);
  });
  it('atomically pins dead-letter raws, protects same-ms sequences, and unpins for later trimming', async () => {
    const t = await fixture(2000);
    for (const g of t.groups) await t.ack(g, await t.read(g));
    const writer = new EventStreamWriter(
      redisStreamClient(redis),
      {
        tenantId: randomUUID(),
        channelAccountId: t.id,
        kind: 'zalo_personal',
      },
      { deadLetterKey: deadKey },
    );
    const raw = (i: number) => ({ id: t.ids[i]!, appendId: uuidv7() });
    const first = await writer.appendRejection('replay_exhausted', raw(9)); // ms-10
    await writer.appendRejection('schema_mismatch', raw(1)); // ms-2, lexical order differs
    expect(await redis.zscore(zaloPinnedKey(t.id), t.ids[9]!)).toBe(t.ids[9]!.split('-')[0]);
    expect((await t.trim()).trimmed).toBe(0); // pin conservatively retains the whole millisecond
    expect(await redis.xrange(t.key, t.ids[1]!, t.ids[1]!)).toHaveLength(1);
    await unpin(redis, t.id, t.ids[9]!);
    expect((await t.trim()).trimmed).toBe(0); // ms-2 still pinned
    expect(await unpin(redis, t.id, t.ids[1]!)).toBe(1);
    expect((await t.trim()).trimmed).toBeGreaterThan(0);
    expect(await redis.xrange(t.key, t.ids[9]!, t.ids[9]!)).toHaveLength(0);
    expect(await redis.xrange(deadKey, first.id, first.id)).toHaveLength(1);
    await writer.close();
  });
  it('keeps a recent pin but expires an old pin and resumes trimming', async () => {
    const recent = await fixture(2000, DEFAULT_DEAD_PIN_MAX_MS - 60_000);
    const expired = await fixture(2000, DEFAULT_DEAD_PIN_MAX_MS + 60_000);
    for (const t of [recent, expired]) {
      for (const g of t.groups) await t.ack(g, await t.read(g));
      await redisStreamClient(redis).xadd(deadKey, [
        'channel_account_id',
        t.id,
        'raw_id',
        t.ids[0]!,
        'rejection_code',
        'replay_exhausted',
      ]);
    }
    expect(await recent.trim()).toMatchObject({ trimmed: 0, reason: 'pinned' });
    expect(await redis.zcard(zaloPinnedKey(recent.id))).toBe(1);
    expect((await expired.trim()).trimmed).toBeGreaterThan(0);
    expect(await redis.zcard(zaloPinnedKey(expired.id))).toBe(0);
    expect(await redis.xrange(expired.key, expired.ids[0]!, expired.ids[0]!)).toHaveLength(0);
    expect(await redis.xlen(deadKey)).toBeGreaterThanOrEqual(2); // expiration never removes dead letters
  });
  it('honors a 2160-hour pin max without applying the setTimeout limit', async () => {
    const t = await fixture(2000, 200 * 3_600_000);
    for (const g of t.groups) await t.ack(g, await t.read(g));
    await redisStreamClient(redis).xadd(deadKey, [
      'channel_account_id',
      t.id,
      'raw_id',
      t.ids[0]!,
      'rejection_code',
      'replay_exhausted',
    ]);
    expect(
      await trimAccountStream(redisTrimClient(redis), t.id, 1000, 2160 * 3_600_000),
    ).toMatchObject({ trimmed: 0, reason: 'pinned' });
    expect(await redis.zcard(zaloPinnedKey(t.id))).toBe(1);
    expect((await t.trim()).trimmed).toBeGreaterThan(0); // default 168 hours now expires it
    expect(await redis.zcard(zaloPinnedKey(t.id))).toBe(0);
  });
  it('re-registration restores a deleted core marker using its surviving witness', async () => {
    const t = await fixture(2000);
    for (const g of t.groups) await t.ack(g, await t.read(g));
    await redis.xgroup('DELCONSUMER', t.key, 'core', ZALO_CORE_BOOTSTRAP_CONSUMER);
    expect(await t.trim()).toMatchObject({ trimmed: 0, reason: 'uncertified_core' });
    await redisRawClient(redis).register(indexKey, t.id);
    const consumers = (await redis.xinfo('CONSUMERS', t.key, 'core')) as unknown[][];
    expect(consumers.some((c) => c[c.indexOf('name') + 1] === ZALO_CORE_BOOTSTRAP_CONSUMER)).toBe(
      true,
    );
    expect((await t.trim()).trimmed).toBeGreaterThan(0);
  });
  it('pins an invalid normalized event referencing a durable account raw', async () => {
    const t = await fixture();
    const tenantId = randomUUID();
    const writer = new EventStreamWriter(
      redisStreamClient(redis),
      {
        tenantId,
        channelAccountId: t.id,
        kind: 'zalo_personal',
      },
      { deadLetterKey: deadKey },
    );
    const ref = await writer.appendEvent(
      { tenantId, channelAccountId: t.id, type: 'invalid' } as never,
      {
        id: t.ids[0]!,
        appendId: uuidv7(),
      },
    );
    expect(ref.deadLetter).toBe('invalid_event');
    expect(await redis.zscore(zaloPinnedKey(t.id), t.ids[0]!)).toBe(t.ids[0]!.split('-')[0]);
    await writer.close();
  });
  it('does not append a dead letter when its atomic pin cannot be written', async () => {
    const t = await fixture();
    await redis.set(zaloPinnedKey(t.id), 'wrong-type');
    const before = await redis.xlen(deadKey);
    await expect(
      redisStreamClient(redis).xadd(deadKey, [
        'channel_account_id',
        t.id,
        'raw_id',
        t.ids[0]!,
        'rejection_code',
        'replay_exhausted',
      ]),
    ).rejects.toThrow();
    expect(await redis.xlen(deadKey)).toBe(before);
  });
  it('dead letters and pins for another account do not hold this stream', async () => {
    const t = await fixture(2000);
    const other = await fixture();
    for (const g of t.groups) await t.ack(g, await t.read(g));
    await redisStreamClient(redis).xadd(deadKey, [
      'channel_account_id',
      other.id,
      'raw_id',
      other.ids[0]!,
      'rejection_code',
      'replay_exhausted',
    ]);
    expect(await redis.zcard(zaloPinnedKey(other.id))).toBe(1);
    expect((await t.trim()).trimmed).toBeGreaterThan(0);
  });
  it('a large shared dead-letter stream no longer disables trimming', async () => {
    const t = await fixture(2000);
    for (const g of t.groups) await t.ack(g, await t.read(g));
    const tx = redis.pipeline();
    for (let i = 0; i < 3000; i++) tx.xadd(deadKey, '*', 'kind', 'raw', 'payload', '{}');
    await tx.exec();
    expect(await redis.xlen(deadKey)).toBeGreaterThan(1000);
    expect((await t.trim()).trimmed).toBeGreaterThan(0);
  });
  it('will not certify an existing $ core even after it reads and acknowledges newer entries', async () => {
    const t = await fixture(1000);
    await redis.xgroup('DESTROY', t.key, ZALO_CORE_GROUP);
    await redis.xgroup('CREATE', t.key, ZALO_CORE_GROUP, '$');
    const added = `${t.ids[0]!.split('-')[0]}-1001`;
    await redis.xadd(t.key, added, 'value', added);
    await t.ack('core', await t.read('core'));
    await t.ack(t.groups[0]!, await t.read(t.groups[0]!, 2000));
    await redisRawClient(redis).register(indexKey, t.id); // BUSYGROUP: do not reset or bless it
    const consumers = (await redis.xinfo('CONSUMERS', t.key, 'core')) as unknown[][];
    expect(consumers.some((c) => c[c.indexOf('name') + 1] === ZALO_CORE_BOOTSTRAP_CONSUMER)).toBe(
      false,
    );
    expect((await t.trim()).trimmed).toBe(0);
    expect(await redis.xlen(t.key)).toBe(1001);
    expect(await redis.xrange(t.key, t.ids[0]!, t.ids[0]!)).toHaveLength(1);
  });
  it('trims a large backlog incrementally within the per-tick work limit', async () => {
    const t = await fixture(4000);
    for (const g of t.groups) await t.ack(g, await t.read(g));
    let total = 0;
    let runs = 0;
    for (let i = 0; i < 10; i++) {
      const r = await t.trim();
      expect(r.trimmed).toBeLessThanOrEqual(TRIM_LIMIT);
      if (r.trimmed === 0) break;
      total += r.trimmed;
      runs++;
    }
    expect(runs).toBeGreaterThan(1);
    expect(total).toBeGreaterThan(3000);
    expect(await redis.xlen(t.key)).toBeLessThanOrEqual(100);
    expect(await redis.xrange(t.key, t.ids.at(-1)!, t.ids.at(-1)!)).toHaveLength(1);
    expect((await t.trim()).trimmed).toBe(0);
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
