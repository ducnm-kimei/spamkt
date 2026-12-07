import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  ZALO_CORE_GROUP,
  zaloCoreAttemptsKey,
  zaloEventsStreamKey,
  zaloPinnedKey,
} from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import {
  CoreStreamConsumer,
  createIngestLogger,
  retryOutcome,
  type CoreConsumerOptions,
  type IngestOutcome,
} from '../../../src/modules/channel/inbound/core-consumer.js';
import type { StreamRecord } from '../../../src/modules/channel/inbound/stream-record.js';
import { createTestStreams } from '../../support/zalo-stream.js';

const connection = {
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
};
const redis = new Redis(connection);
redis.on('error', () => {
  /* Connection failures reject the commands awaited by these tests. */
});
const fixtures: ReturnType<typeof createTestStreams>[] = [];
const consumers: CoreStreamConsumer[] = [];
const secret = `PRIVATE-PAYLOAD-${uuidv7()}`;
const logs: string[] = [];
const logger = createIngestLogger(
  'debug',
  new Writable({
    write(chunk: Buffer, _encoding, done) {
      logs.push(chunk.toString());
      done();
    },
  }),
);
const scope = () => ({
  tenantId: uuidv7(),
  channelAccountId: uuidv7(),
  kind: 'zalo_personal' as const,
});
const envelope = () => ({
  listener: 'message',
  payload: { text: secret },
  receivedAt: new Date().toISOString(),
});
const fixture = () => {
  const streams = createTestStreams(redis);
  fixtures.push(streams);
  return streams;
};
const consumer = (
  streams: ReturnType<typeof fixture>,
  process: (record: StreamRecord) => Promise<IngestOutcome>,
  options: CoreConsumerOptions = {},
) => {
  let connections = 0;
  const instance = new CoreStreamConsumer({
    connect: () => new Redis({ ...connection, commandTimeout: ++connections === 1 ? 5 : 1_000 }),
    process,
    logger,
    options: {
      indexKey: streams.indexKey,
      deadLetterKey: streams.deadLetterKey,
      consumer: `core:${uuidv7()}`,
      blockMs: 20,
      claimIdleMs: 30,
      discoverMs: 40,
      batch: 2,
      ...options,
    },
  });
  consumers.push(instance);
  return instance;
};
const pending = async (accountId: string) => {
  const result = (await redis.xpending(zaloEventsStreamKey(accountId), ZALO_CORE_GROUP)) as [
    number,
    ...unknown[],
  ];
  return result[0];
};
const acked = async (accountId: string) => {
  expect(await pending(accountId)).toBe(0);
  expect(await redis.hgetall(zaloCoreAttemptsKey(accountId))).toEqual({});
};
afterEach(async () => {
  await Promise.all(consumers.splice(0).map((c) => c.stop()));
  expect(logs.join('')).not.toContain(secret);
});
afterAll(async () => {
  try {
    for (const streams of fixtures) await streams.cleanup();
  } finally {
    await redis.quit();
  }
});

describe('CoreStreamConsumer (Compose Redis)', () => {
  it.each(['42501', '23505', '23503', 'P0001', '42703', '42P01', '57014', 'no_state'])(
    'counts non-infrastructure failure %s and eventually dead-letters it',
    async (code) => {
      const streams = fixture();
      const s = scope();
      await streams.register(s.channelAccountId);
      await streams.appendRaw(s, envelope());
      const error =
        code === 'no_state'
          ? Object.assign(new Error('CHAT_EVENT_DB_FAILED'), { code: 'CHAT_EVENT_DB_FAILED' })
          : Object.assign(new Error('private SQL'), { cause: { code } });
      const process = vi.fn(async (): Promise<IngestOutcome> => retryOutcome(error));
      consumer(streams, process, { maxAttempts: 2, claimIdleMs: 5 }).start();
      await vi.waitFor(async () => expect(await redis.xlen(streams.deadLetterKey)).toBe(1));
      expect(process).toHaveBeenCalledTimes(2);
      const rows = await redis.xrange(streams.deadLetterKey, '-', '+');
      const fields = rows[0]![1];
      expect(fields[fields.indexOf('error_code') + 1]).toBe('attempts_exhausted');
      expect(fields[fields.indexOf('attempts') + 1]).toBe('2');
      await acked(s.channelAccountId);
    },
  );

  it('disconnects both clients even when Redis quit fails', async () => {
    const streams = fixture();
    const clients: Redis[] = [];
    const c = new CoreStreamConsumer({
      connect: () => {
        const client = new Redis(connection);
        clients.push(client);
        return client;
      },
      logger,
      process: async () => ({ kind: 'ack' }),
      options: { indexKey: streams.indexKey, deadLetterKey: streams.deadLetterKey, blockMs: 20 },
    });
    const error = Object.assign(new Error('TEST_QUIT_FAILED'), { code: 'TEST_QUIT_FAILED' });
    vi.spyOn(clients[0]!, 'quit').mockRejectedValueOnce(error);
    const disconnects = clients.map((client) => vi.spyOn(client, 'disconnect'));
    c.start();
    await expect(c.stop()).rejects.toBe(error);
    for (const disconnect of disconnects) expect(disconnect).toHaveBeenCalled();
  });

  it.each([
    ...[
      'DB_08006',
      'DB_57P01',
      'DB_40001',
      'DB_40P01',
      'DB_53300',
      'DB_POOL',
      'DB_UNAVAILABLE',
    ].map((code) => ({ code, blockMs: 20 })),
    // Repeated processing across real blocking reads can exceed vi.waitFor's one-second default.
    { code: 'DB_40001', blockMs: 250 },
  ])(
    'does not spend attempts during $code (blockMs=$blockMs), then processes the same pending entry',
    async ({ code, blockMs }) => {
      const streams = fixture();
      const s = scope();
      await streams.register(s.channelAccountId);
      const ref = await streams.appendRaw(s, envelope());
      let available = false;
      const process = vi.fn(async (): Promise<IngestOutcome> =>
        available ? { kind: 'ack' } : { kind: 'retry', code },
      );
      consumer(streams, process, { maxAttempts: 2, claimIdleMs: 5, blockMs }).start();
      await eventually(() => expect(process.mock.calls.length).toBeGreaterThan(5));
      expect(await redis.hget(zaloCoreAttemptsKey(s.channelAccountId), ref.id)).toBeNull();
      expect(await redis.xlen(streams.deadLetterKey)).toBe(0);
      expect(await pending(s.channelAccountId)).toBe(1);
      available = true;
      await eventually(() => acked(s.channelAccountId));
    },
  );
  it('does not exhaust an old counter while infrastructure is unavailable', async () => {
    const streams = fixture();
    const s = scope();
    await streams.register(s.channelAccountId);
    const ref = await streams.appendRaw(s, envelope());
    await redis.hset(zaloCoreAttemptsKey(s.channelAccountId), ref.id, 100);
    let available = false;
    const process = vi.fn(async (): Promise<IngestOutcome> =>
      available ? { kind: 'ack' } : { kind: 'retry', code: 'DB_POOL' },
    );
    consumer(streams, process, { maxAttempts: 2, claimIdleMs: 5 }).start();
    await eventually(() => expect(process.mock.calls.length).toBeGreaterThan(5));
    expect(await redis.hget(zaloCoreAttemptsKey(s.channelAccountId), ref.id)).toBe('100');
    expect(await redis.xlen(streams.deadLetterKey)).toBe(0);
    available = true;
    await eventually(() => acked(s.channelAccountId));
  });
  it('keeps retrying thrown Redis connection failures without exhausting attempts', async () => {
    const streams = fixture();
    const s = scope();
    await streams.register(s.channelAccountId);
    const ref = await streams.appendRaw(s, envelope());
    const process = vi.fn(async (): Promise<IngestOutcome> => {
      throw Object.assign(new Error('connection closed'), { code: 'ECONNRESET' });
    });
    consumer(streams, process, { maxAttempts: 1, claimIdleMs: 5 }).start();
    await eventually(() => expect(process.mock.calls.length).toBeGreaterThan(5));
    expect(await redis.hget(zaloCoreAttemptsKey(s.channelAccountId), ref.id)).toBeNull();
    expect(await redis.xlen(streams.deadLetterKey)).toBe(0);
  });

  it('acks and clears attempts, preserves marker consumers', async () => {
    const streams = fixture();
    const s = scope();
    await streams.register(s.channelAccountId);
    const key = zaloEventsStreamKey(s.channelAccountId);
    const before = (await redis.xinfo('CONSUMERS', key, ZALO_CORE_GROUP)) as string[][];
    await streams.appendRaw(s, envelope());
    const process = vi.fn(async (): Promise<IngestOutcome> => ({ kind: 'ack' }));
    const c = consumer(streams, process);
    c.start();
    await vi.waitFor(async () => {
      expect(process).toHaveBeenCalledOnce();
      await acked(s.channelAccountId);
    });
    await c.stop();
    const after = (await redis.xinfo('CONSUMERS', key, ZALO_CORE_GROUP)) as string[][];
    const stable = (rows: string[][]) =>
      rows.map((row) => ({
        name: row[row.indexOf('name') + 1],
        pending: row[row.indexOf('pending') + 1],
      }));
    expect(stable(after).filter((row) => row.name?.startsWith('gateway:'))).toEqual(stable(before));
    expect(() => c.start()).toThrow(expect.objectContaining({ code: 'CORE_CONSUMER_STATE' }));
  });
  it('retries twice before acknowledging', async () => {
    const streams = fixture();
    const s = scope();
    await streams.register(s.channelAccountId);
    await streams.appendRaw(s, envelope());
    let attempts = 0;
    const process = vi.fn(async (): Promise<IngestOutcome> =>
      ++attempts < 3 ? { kind: 'retry', code: 'TEMPORARY' } : { kind: 'ack' },
    );
    consumer(streams, process).start();
    await vi.waitFor(async () => {
      expect(process).toHaveBeenCalledTimes(3);
      await acked(s.channelAccountId);
    });
  });
  it('exhausts attempts once, pins the source and never copies its payload', async () => {
    const streams = fixture();
    const s = scope();
    await streams.register(s.channelAccountId);
    const ref = await streams.appendRaw(s, envelope());
    const process = vi.fn(async (): Promise<IngestOutcome> => {
      throw new Error(secret);
    });
    consumer(streams, process, { maxAttempts: 2 }).start();
    await vi.waitFor(async () => expect(await redis.xlen(streams.deadLetterKey)).toBe(1));
    expect(process).toHaveBeenCalledTimes(2);
    const retries = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter(
        (line) => line.msg === 'ingest.retry' && line.channelAccountId === s.channelAccountId,
      );
    expect(retries).toHaveLength(1);
    expect(
      retries.every(
        (line) =>
          line.code === 'PROCESS_FAILED' && line.level === 'error' && line.err !== undefined,
      ),
    ).toBe(true);
    const rows = await redis.xrange(streams.deadLetterKey, '-', '+');
    const dead = Object.fromEntries(
      rows[0]![1].reduce<[string, string][]>((pairs, value, i, all) => {
        if (i % 2 === 0) pairs.push([value, all[i + 1]!]);
        return pairs;
      }, []),
    );
    expect(dead).toMatchObject({
      kind: 'core',
      error_code: 'attempts_exhausted',
      source_id: ref.id,
      channel_account_id: s.channelAccountId,
      claimed_tenant_id: s.tenantId,
      attempts: '2',
    });
    expect(dead).not.toHaveProperty('payload');
    expect(JSON.stringify(dead)).not.toContain(secret);
    expect(await redis.zscore(zaloPinnedKey(s.channelAccountId), ref.id)).toBe(
      ref.id.split('-')[0],
    );
    await acked(s.channelAccountId);
    await sleep(100);
    expect(await redis.xlen(streams.deadLetterKey)).toBe(1);
  });
  it('dead letters a refused record without invoking the processor', async () => {
    const streams = fixture();
    const s = scope();
    await streams.register(s.channelAccountId);
    await redis.xadd(
      zaloEventsStreamKey(s.channelAccountId),
      '*',
      'kind',
      'rejection',
      'payload',
      secret,
    );
    const process = vi.fn(async (): Promise<IngestOutcome> => ({ kind: 'ack' }));
    consumer(streams, process).start();
    await vi.waitFor(async () => expect(await redis.xlen(streams.deadLetterKey)).toBe(1));
    expect(process).not.toHaveBeenCalled();
    await acked(s.channelAccountId);
  });
  it('takes over a dead consumer after its idle threshold', async () => {
    const streams = fixture();
    const s = scope();
    await streams.register(s.channelAccountId);
    await streams.appendRaw(s, envelope());
    await redis.xreadgroup(
      'GROUP',
      ZALO_CORE_GROUP,
      'core:dead',
      'STREAMS',
      zaloEventsStreamKey(s.channelAccountId),
      '>',
    );
    const process = vi.fn(async (): Promise<IngestOutcome> => ({ kind: 'ack' }));
    consumer(streams, process, { claimIdleMs: 80 }).start();
    await vi.waitFor(async () => {
      expect(process).toHaveBeenCalledOnce();
      await acked(s.channelAccountId);
    });
  });
  it('recovers all of its own PEL in id order before new entries', async () => {
    const streams = fixture();
    const s = scope();
    await streams.register(s.channelAccountId);
    const refs = [];
    for (let i = 0; i < 5; i++) refs.push(await streams.appendRaw(s, envelope()));
    await redis.xreadgroup(
      'GROUP',
      ZALO_CORE_GROUP,
      'core:restart',
      'STREAMS',
      zaloEventsStreamKey(s.channelAccountId),
      '>',
    );
    const fresh = await streams.appendRaw(s, envelope());
    const seen: string[] = [];
    const process = vi.fn(async (record: StreamRecord): Promise<IngestOutcome> => {
      seen.push(record.id);
      return { kind: 'ack' };
    });
    const c = consumer(streams, process, { consumer: 'core:restart', claimIdleMs: 60_000 });
    c.start();
    expect(() => c.start()).toThrow(expect.objectContaining({ code: 'CORE_CONSUMER_STATE' }));
    await vi.waitFor(async () => {
      expect(process).toHaveBeenCalledTimes(6);
      await acked(s.channelAccountId);
    });
    expect(seen).toEqual([...refs, fresh].map((ref) => ref.id));
  });
  it('keeps reading other accounts when reclaimed entry processing fails', async () => {
    const streams = fixture();
    const bad = scope();
    const good = scope();
    await streams.register(bad.channelAccountId);
    await streams.register(good.channelAccountId);
    const source = await streams.appendRaw(bad, envelope());
    await redis.xreadgroup(
      'GROUP',
      ZALO_CORE_GROUP,
      'core:dead',
      'STREAMS',
      zaloEventsStreamKey(bad.channelAccountId),
      '>',
    );
    // Reclaim succeeds, then HGET fails persistently for this account only.
    await redis.set(zaloCoreAttemptsKey(bad.channelAccountId), 'wrong-type');
    await sleep(5);
    const process = vi.fn(async (): Promise<IngestOutcome> => ({ kind: 'ack' }));
    const c = consumer(streams, process, { concurrency: 1, claimIdleMs: 1 });
    c.start();
    for (let count = 1; count <= 2; count++) {
      await streams.appendRaw(good, envelope());
      await vi.waitFor(async () => {
        expect(process).toHaveBeenCalledTimes(count);
        await acked(good.channelAccountId);
      });
    }
    await c.stop();
    expect(await pending(bad.channelAccountId)).toBe(1);
    expect(
      await redis.xrange(zaloEventsStreamKey(bad.channelAccountId), source.id, source.id),
    ).toHaveLength(1);
    const errors = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter(
        (line) =>
          line.msg === 'ingest.redis_error' && line.channelAccountId === bad.channelAccountId,
      );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((line) => line.level === 'error' && line.err !== undefined)).toBe(true);
  });
  it('drops missing groups, keeps other streams flowing and throttles warnings', async () => {
    const streams = fixture();
    const good = scope();
    const bad = scope();
    // appendRaw tracks the missing-group key for cleanup without registering it.
    await streams.appendRaw(bad, envelope());
    await redis.sadd(
      streams.indexKey,
      bad.channelAccountId,
      'invalid',
      good.channelAccountId.toUpperCase(),
    );
    await streams.register(good.channelAccountId);
    await streams.appendRaw(good, envelope());
    const process = vi.fn(async (): Promise<IngestOutcome> => ({ kind: 'ack' }));
    consumer(streams, process).start();
    await vi.waitFor(async () => {
      expect(process).toHaveBeenCalledOnce();
      await acked(good.channelAccountId);
    });
    await sleep(150);
    const warnings = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.channelAccountId === bad.channelAccountId);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      msg: 'ingest.group_missing',
      code: 'CORE_GROUP_MISSING',
      level: 'warn',
    });
  });
  const pruning = (
    streams: ReturnType<typeof fixture>,
    process: (record: StreamRecord) => Promise<IngestOutcome>,
    removedAccounts: (tenantId: string, ids: string[]) => Promise<Set<string>>,
  ) => {
    const c = new CoreStreamConsumer({
      connect: () => new Redis(connection),
      process,
      removedAccounts,
      logger,
      options: {
        indexKey: streams.indexKey,
        deadLetterKey: streams.deadLetterKey,
        consumer: `core:${uuidv7()}`,
        blockMs: 20,
        claimIdleMs: 30,
        discoverMs: 40,
        pruneMs: 30,
      },
    });
    consumers.push(c);
    c.start();
    return c;
  };
  const only = (...ids: string[]) =>
    vi.fn(
      async (_tenant: string, candidates: string[]) =>
        new Set(candidates.filter((id) => ids.includes(id))),
    );
  it('unindexes a removed account only once its stream is read and acked to the end', async () => {
    const streams = fixture();
    const removed = scope();
    const active = scope();
    for (const s of [removed, active]) {
      await streams.register(s.channelAccountId);
      await streams.appendRaw(s, envelope());
    }
    await streams.appendRaw(removed, envelope());
    let ack = false;
    const process = vi.fn(async (): Promise<IngestOutcome> =>
      ack ? { kind: 'ack' } : { kind: 'retry', code: 'X' },
    );
    const removedAccounts = only(removed.channelAccountId);
    const member = (s: ReturnType<typeof scope>) =>
      redis.sismember(streams.indexKey, s.channelAccountId);
    pruning(streams, process, removedAccounts);
    // Pending entries (never acked) keep both accounts indexed, however many prune passes run.
    await vi.waitFor(() => expect(process.mock.calls.length).toBeGreaterThanOrEqual(6));
    await sleep(150);
    expect([await member(removed), await member(active)]).toEqual([1, 1]);
    expect(removedAccounts).not.toHaveBeenCalled();
    ack = true;
    await vi.waitFor(async () => expect(await member(removed)).toBe(0));
    // One lookup per tenant with every drained candidate of it.
    expect(removedAccounts).toHaveBeenCalledWith(removed.tenantId.toLowerCase(), [
      removed.channelAccountId,
    ]);
    await acked(removed.channelAccountId);
    await sleep(100);
    expect(await member(active)).toBe(1); // drained, but not removed
    const lines = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.filter((l) => l.msg === 'ingest.stream_unindexed')).toEqual([
      expect.objectContaining({ channelAccountId: removed.channelAccountId, level: 'info' }),
    ]);
    // The gateway registers again when a child starts: that entry is consumed, then (still
    // removed and drained) the account is pruned again.
    const calls = process.mock.calls.length;
    await streams.register(removed.channelAccountId);
    await streams.appendRaw(removed, envelope());
    await vi.waitFor(() => expect(process.mock.calls.length).toBe(calls + 1));
    await acked(removed.channelAccountId);
    await vi.waitFor(async () => expect(await member(removed)).toBe(0));
    await redis.del(`${streams.indexKey}:pruned`);
  });
  it('re-adds a pruned stream that gets an entry without a new registration', async () => {
    const streams = fixture();
    const s = scope();
    await streams.register(s.channelAccountId);
    await streams.appendRaw(s, envelope());
    const process = vi.fn(async (): Promise<IngestOutcome> => ({ kind: 'ack' }));
    pruning(streams, process, only(s.channelAccountId));
    await vi.waitFor(async () =>
      expect(await redis.sismember(streams.indexKey, s.channelAccountId)).toBe(0),
    );
    // A child still running past the grace period writes again (it registered only at start).
    await streams.appendRaw(s, envelope());
    await vi.waitFor(() => expect(process).toHaveBeenCalledTimes(2));
    await acked(s.channelAccountId);
    const lines = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toContainEqual(
      expect.objectContaining({
        msg: 'ingest.stream_reindexed',
        channelAccountId: s.channelAccountId,
      }),
    );
    await redis.del(`${streams.indexKey}:pruned`);
  });
  it('keeps the index when an entry lands between the drain check and the removal', async () => {
    const streams = fixture();
    const s = scope();
    await streams.register(s.channelAccountId);
    await streams.appendRaw(s, envelope());
    let late = false;
    const process = vi.fn(async (): Promise<IngestOutcome> => ({ kind: 'ack' }));
    // Written while the account is looked up: the removal script sees an unread entry and stops.
    const removedAccounts = vi.fn(async (_tenant: string, ids: string[]) => {
      if (!late) await streams.appendRaw(s, envelope());
      late = true;
      return new Set(ids);
    });
    pruning(streams, process, removedAccounts);
    await vi.waitFor(async () =>
      expect(await redis.sismember(streams.indexKey, s.channelAccountId)).toBe(0),
    );
    // Removed only by the second pass, after the late entry was consumed (a removal by the first
    // would have left it unread: one process call, one lookup).
    expect(removedAccounts).toHaveBeenCalledTimes(2);
    expect(process).toHaveBeenCalledTimes(2);
    await acked(s.channelAccountId);
    await redis.del(`${streams.indexKey}:pruned`);
  });
  it('keeps ingesting while a prune pass waits on the database', async () => {
    const streams = fixture();
    const s = scope();
    await streams.register(s.channelAccountId);
    await streams.appendRaw(s, envelope());
    let release: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const removedAccounts = vi.fn(async () => {
      await blocked;
      return new Set<string>();
    });
    const process = vi.fn(async (): Promise<IngestOutcome> => ({ kind: 'ack' }));
    pruning(streams, process, removedAccounts);
    await vi.waitFor(() => expect(removedAccounts).toHaveBeenCalled());
    for (let i = 0; i < 3; i++) await streams.appendRaw(s, envelope());
    await vi.waitFor(() => expect(process).toHaveBeenCalledTimes(4));
    await acked(s.channelAccountId);
    expect(removedAccounts).toHaveBeenCalledOnce(); // one pass at a time
    release();
  });
});
