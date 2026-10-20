import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectRedis,
  EVENTS_STREAM,
  EventStreamWriter,
  redisStreamClient,
  StreamWriteError,
  type StreamClient,
  type StreamScope,
  type StreamWriterOptions,
} from './stream.js';

const scope: StreamScope = {
  tenantId: '0193a6f0-0000-7000-8000-000000000001',
  channelAccountId: '0193a6f0-0000-7000-8000-0000000000a1',
  kind: 'zalo_personal',
};
const OTHER_TENANT = '0193a6f0-0000-7000-8000-000000000002';
const NOW = new Date('2026-10-20T03:04:05.000Z');
const SECRET = 'zpw_sek=cookie-secret-123';

const event = (overrides: Record<string, unknown> = {}) => ({
  type: 'message',
  tenantId: scope.tenantId,
  channelAccountId: scope.channelAccountId,
  externalEventId: '7001',
  ...overrides,
});

const toMap = (fields: readonly string[]) => {
  const map: Record<string, string> = {};
  for (let i = 0; i < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!;
  return map;
};

/** In-memory XADD: records every call; `fail(n)` makes the next n calls throw. */
class FakeStream implements StreamClient {
  readonly entries: { key: string; fields: readonly string[]; id: string }[] = [];
  calls = 0;
  private failures = 0;
  private gate: Promise<void> | null = null;
  private open: (() => void) | null = null;

  fail(n: number, message = `ECONNREFUSED redis://user:${SECRET}@redis:6379`): void {
    this.failures = n;
    this.message = message;
  }
  private message = '';

  /** Holds every XADD until `release()`. */
  block(): void {
    this.gate = new Promise((resolve) => (this.open = resolve));
  }
  release(): void {
    this.open?.();
    this.gate = null;
  }

  async xadd(key: string, fields: readonly string[]): Promise<string> {
    this.calls++;
    if (this.gate) await this.gate;
    if (this.failures > 0) {
      this.failures--;
      throw new Error(this.message);
    }
    const id = `${Date.parse('2026-10-20T00:00:00Z')}-${this.entries.length}`;
    this.entries.push({ key, fields: [...fields], id });
    return id;
  }
}

function setup(options: StreamWriterOptions = {}) {
  const fake = new FakeStream();
  const sleeps: number[] = [];
  const writer = new EventStreamWriter(fake, scope, {
    now: () => NOW,
    random: () => 0.999999,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...options,
  });
  return { fake, writer, sleeps };
}

async function rejection(promise: Promise<unknown>): Promise<StreamWriteError> {
  const err = await promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(StreamWriteError);
  return err as StreamWriteError;
}

describe('EventStreamWriter records', () => {
  it('writes the raw payload with the trusted scope, ignoring any scope inside the payload', async () => {
    const { fake, writer } = setup();
    const payload = { tenant_id: OTHER_TENANT, tenantId: OTHER_TENANT, data: { msgId: '7001' } };
    const id = await writer.appendRaw(payload);

    expect(fake.entries).toHaveLength(1);
    expect(fake.entries[0]!.id).toBe(id);
    expect(fake.entries[0]!.key).toBe(EVENTS_STREAM);
    expect(toMap(fake.entries[0]!.fields)).toEqual({
      v: '1',
      kind: 'raw',
      tenant_id: scope.tenantId,
      channel_account_id: scope.channelAccountId,
      channel_kind: 'zalo_personal',
      received_at: NOW.toISOString(),
      payload: JSON.stringify(payload),
    });
  });

  it('keeps the scope the writer was created with, even if the caller mutates its object', async () => {
    const mutable = { ...scope };
    const fake = new FakeStream();
    const writer = new EventStreamWriter(fake, mutable);
    mutable.tenantId = OTHER_TENANT;
    await writer.appendRaw({});
    expect(toMap(fake.entries[0]!.fields).tenant_id).toBe(scope.tenantId);
  });

  it('writes the normalized event after its raw entry and references the raw id', async () => {
    const { fake, writer } = setup();
    const rawId = await writer.appendRaw({ msgId: '7001' });
    const eventId = await writer.appendEvent(event(), rawId);

    expect(fake.entries.map((e) => toMap(e.fields).kind)).toEqual(['raw', 'event']);
    expect(fake.entries[1]!.id).toBe(eventId);
    expect(toMap(fake.entries[1]!.fields)).toEqual({
      v: '1',
      kind: 'event',
      tenant_id: scope.tenantId,
      channel_account_id: scope.channelAccountId,
      channel_kind: 'zalo_personal',
      received_at: NOW.toISOString(),
      event_type: 'message',
      raw_id: rawId,
      payload: JSON.stringify(event()),
    });
  });

  it('writes a status event without raw_id', async () => {
    const { fake, writer } = setup();
    await writer.appendEvent(event({ type: 'status', state: 'connected' }), null);
    const fields = toMap(fake.entries[0]!.fields);
    expect(fields.event_type).toBe('status');
    expect(fields).not.toHaveProperty('raw_id');
  });

  it.each([
    ['another tenant', { tenantId: OTHER_TENANT }],
    ['another account', { channelAccountId: OTHER_TENANT }],
  ])('refuses an event for %s and writes nothing', async (_name, overrides) => {
    const { fake, writer } = setup();
    const err = await rejection(writer.appendEvent(event(overrides), null));
    expect(err.code).toBe('scope_mismatch');
    expect(fake.calls).toBe(0);
    expect(writer.pending).toBe(0);
  });

  it('serializes bigint ids as decimal strings', async () => {
    const { fake, writer } = setup();
    await writer.appendRaw({ msgId: 12345678901234567890n });
    expect(toMap(fake.entries[0]!.fields).payload).toBe('{"msgId":"12345678901234567890"}');
  });

  it.each([
    ['a circular payload', () => ((o: Record<string, unknown>) => ((o.self = o), o))({})],
    ['undefined', () => undefined],
    ['a function', () => () => SECRET],
  ])('rejects %s as unserializable without writing', async (_name, make) => {
    const { fake, writer } = setup();
    const err = await rejection(writer.appendRaw(make()));
    expect(err.code).toBe('unserializable');
    expect(err.message).not.toContain(SECRET);
    expect(fake.calls).toBe(0);
  });

  it('never adds trimming arguments (MAXLEN/MINID) to XADD', async () => {
    const { fake, writer } = setup();
    await writer.appendRaw({ text: 'MAXLEN' });
    const keys = Object.keys(toMap(fake.entries[0]!.fields));
    expect(keys.map((k) => k.toUpperCase())).not.toContain('MAXLEN');
    expect(keys.map((k) => k.toUpperCase())).not.toContain('MINID');
  });

  it('writes appends one at a time in call order', async () => {
    const { fake, writer } = setup();
    const ids = await Promise.all(Array.from({ length: 20 }, (_, i) => writer.appendRaw({ i })));
    expect(fake.entries.map((e) => JSON.parse(toMap(e.fields).payload!) as unknown)).toEqual(
      Array.from({ length: 20 }, (_, i) => ({ i })),
    );
    expect(ids).toEqual(fake.entries.map((e) => e.id));
  });
});

describe('EventStreamWriter retry', () => {
  it('retries a failing XADD with doubling, capped backoff and then resolves', async () => {
    const { fake, writer, sleeps } = setup({ baseDelayMs: 100, maxDelayMs: 300, maxAttempts: 5 });
    fake.fail(4);
    const id = await writer.appendRaw({ a: 1 });
    expect(id).toBe(fake.entries[0]!.id);
    expect(fake.calls).toBe(5);
    expect(sleeps).toEqual([100, 200, 300, 300]);
  });

  it('applies jitter between half and the full delay', async () => {
    const { fake, writer, sleeps } = setup({ baseDelayMs: 100, random: () => 0 });
    fake.fail(2);
    await writer.appendRaw({});
    expect(sleeps).toEqual([50, 100]);
  });

  it('rejects with unavailable after maxAttempts without leaking the Redis error text', async () => {
    const { fake, writer } = setup({ maxAttempts: 3 });
    fake.fail(10);
    const err = await rejection(writer.appendRaw({ text: 'hello' }));
    expect(err.code).toBe('unavailable');
    expect(err.message).toBe('XADD failed after 3 attempts (Error)');
    expect(err.message).not.toContain(SECRET);
    expect(fake.calls).toBe(3);
    expect(fake.entries).toHaveLength(0);
  });

  it('fails every queued append once Redis stays down, then accepts new ones', async () => {
    const { fake, writer } = setup({ maxAttempts: 2 });
    fake.fail(2);
    const results = await Promise.allSettled([
      writer.appendRaw({ n: 1 }),
      writer.appendRaw({ n: 2 }),
      writer.appendRaw({ n: 3 }),
    ]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    for (const r of results) {
      expect(((r as PromiseRejectedResult).reason as StreamWriteError).code).toBe('unavailable');
    }
    expect(writer.pending).toBe(0);

    await writer.appendRaw({ n: 4 });
    expect(fake.entries.map((e) => toMap(e.fields).payload)).toEqual(['{"n":4}']);
  });
});

describe('EventStreamWriter backpressure and shutdown', () => {
  it('refuses appends beyond maxPending and still writes every accepted one', async () => {
    const { fake, writer } = setup({ maxPending: 2 });
    fake.block();
    const first = writer.appendRaw({ n: 1 });
    const second = writer.appendRaw({ n: 2 });
    expect(writer.accepting).toBe(false);

    const err = await rejection(writer.appendRaw({ n: 3 }));
    expect(err.code).toBe('backpressure');
    expect(writer.pending).toBe(2);

    fake.release();
    await Promise.all([first, second]);
    expect(fake.entries.map((e) => toMap(e.fields).payload)).toEqual(['{"n":1}', '{"n":2}']);
    expect(writer.accepting).toBe(true);
  });

  it('close() waits for accepted appends, then refuses new ones', async () => {
    const { fake, writer } = setup();
    fake.block();
    const pending = [writer.appendRaw({ n: 1 }), writer.appendEvent(event(), null)];
    let closed = false;
    const closing = writer.close().then(() => (closed = true));

    expect((await rejection(writer.appendRaw({ n: 2 }))).code).toBe('closed');
    await Promise.resolve();
    expect(closed).toBe(false);

    fake.release();
    await closing;
    await Promise.all(pending);
    expect(fake.entries).toHaveLength(2);
    expect(writer.accepting).toBe(false);
  });

  it('close() resolves after bounded retries even when Redis is down', async () => {
    const { fake, writer } = setup({ maxAttempts: 2 });
    fake.fail(100);
    const append = writer.appendRaw({});
    await writer.close();
    expect((await rejection(append)).code).toBe('unavailable');
    expect(fake.calls).toBe(2);
  });

  it('close() on an idle writer resolves at once', async () => {
    const { writer } = setup();
    await expect(writer.close()).resolves.toBeUndefined();
  });
});

describe('EventStreamWriter configuration', () => {
  it.each([
    ['tenantId', { ...scope, tenantId: 'not-a-uuid' }],
    ['channelAccountId', { ...scope, channelAccountId: '' }],
    ['kind', { ...scope, kind: 'sms' as StreamScope['kind'] }],
  ])('rejects an invalid %s', (_name, bad) => {
    expect(() => new EventStreamWriter(new FakeStream(), bad)).toThrow(TypeError);
  });

  it.each(['maxPending', 'maxAttempts', 'baseDelayMs', 'maxDelayMs'] as const)(
    'rejects a non-positive or fractional %s',
    (name) => {
      for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => new EventStreamWriter(new FakeStream(), scope, { [name]: value })).toThrow(
          RangeError,
        );
      }
    },
  );
});

// Real XADD semantics against the Compose Redis (Valkey); `make test` starts it.
describe('EventStreamWriter against Redis', () => {
  const url = process.env.REDIS_URL ?? 'redis://redis:6379';
  let redis: Redis;
  const keys: string[] = [];
  const key = () => {
    const k = `test:zalo:events:${randomUUID()}`;
    keys.push(k);
    return k;
  };

  beforeAll(async () => {
    redis = connectRedis(url);
    await new Promise<void>((resolve, reject) => {
      redis.once('ready', resolve);
      redis.once('error', reject);
    });
  });
  afterAll(async () => {
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  });

  it('stores raw then event entries with increasing ids and the expected fields', async () => {
    const k = key();
    const writer = new EventStreamWriter(redisStreamClient(redis), scope, {
      key: k,
      now: () => NOW,
    });
    const rawId = await writer.appendRaw({ msgId: '7001', text: 'xin chào' });
    const eventId = await writer.appendEvent(event(), rawId);

    const entries = await redis.xrange(k, '-', '+');
    expect(entries.map(([id]) => id)).toEqual([rawId, eventId]);
    expect(toMap(entries[0]![1])).toMatchObject({
      kind: 'raw',
      tenant_id: scope.tenantId,
      channel_account_id: scope.channelAccountId,
      payload: '{"msgId":"7001","text":"xin chào"}',
    });
    expect(toMap(entries[1]![1])).toMatchObject({ kind: 'event', raw_id: rawId });
  });

  it('keeps every entry: no trimming after many appends', async () => {
    const k = key();
    const writer = new EventStreamWriter(redisStreamClient(redis), scope, { key: k });
    await Promise.all(Array.from({ length: 250 }, (_, i) => writer.appendRaw({ i })));
    expect(await redis.xlen(k)).toBe(250);
    const info = (await redis.call('XINFO', 'STREAM', k)) as unknown[];
    expect(info[info.indexOf('max-deleted-entry-id') + 1]).toBe('0-0');
  });

  it('surfaces an unreachable Redis as unavailable instead of queueing in ioredis', async () => {
    const down = connectRedis('redis://127.0.0.1:1', 200);
    down.on('error', () => {});
    try {
      const writer = new EventStreamWriter(redisStreamClient(down), scope, {
        maxAttempts: 2,
        baseDelayMs: 10,
      });
      expect((await rejection(writer.appendRaw({}))).code).toBe('unavailable');
    } finally {
      down.disconnect();
    }
  });
});
