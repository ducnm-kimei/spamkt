import { randomUUID } from 'node:crypto';
import { errorFields } from '@spamkt/logger';
import {
  zaloPinnedKey,
  zaloEventsStreamKey,
  type AccountScope,
  type InboundEvent,
} from '@spamkt/shared';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  connectRedis,
  DEAD_LETTER_STREAM,
  EventStreamWriter,
  redisStreamClient,
  StreamWriteError,
  type RejectionRef,
  type StreamClient,
  type StreamEntryRef,
  type StreamScope,
  type StreamWriterOptions,
} from './stream.js';
import { NORMALIZE_REJECTIONS, type NormalizeRejection } from './channel/normalize.js';

const scope: StreamScope = {
  tenantId: '0193a6f0-0000-7000-8000-000000000001',
  channelAccountId: '0193a6f0-0000-7000-8000-0000000000a1',
  kind: 'zalo_personal',
};
const OTHER_TENANT = '0193a6f0-0000-7000-8000-000000000002';
const NOW = new Date('2026-10-20T03:04:05.000Z');
const SECRET = 'zpw_sek=cookie-secret-123';
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const event = (overrides: Record<string, unknown> = {}) =>
  ({
    type: 'message',
    tenantId: scope.tenantId,
    channelAccountId: scope.channelAccountId,
    externalEventId: '7001',
    cliMsgId: null,
    threadType: 'user',
    threadId: '4400001',
    senderUid: '4400001',
    senderName: null,
    direction: 'inbound',
    origin: 'customer',
    externalMessageId: null,
    msgType: 'webchat',
    ts: null,
    receivedAt: '2026-10-20T03:04:00.000Z',
    quoteMsgId: null,
    text: 'Chào spa',
    attachment: null,
    delivery: 'history', // S3-15a: the writer's schema pass always sets it
    ...overrides,
  }) as InboundEvent;

const statusEvent = () =>
  ({
    type: 'status',
    tenantId: scope.tenantId,
    channelAccountId: scope.channelAccountId,
    state: 'connected',
    reason: null,
    closeCode: null,
    lastProbeAt: NOW.toISOString(),
    at: NOW.toISOString(),
  }) as InboundEvent;

const toMap = (fields: readonly string[]) => {
  const map: Record<string, string> = {};
  for (let i = 0; i < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!;
  return map;
};

/** In-memory XADD: records every call; `fail(n)` makes the next n calls throw. */
class FakeStream implements StreamClient {
  readonly entries: { key: string; fields: readonly string[]; id: string }[] = [];
  readonly attempts: (readonly string[])[] = [];
  calls = 0;
  /** What `isReady()` reports (ioredis: `status === 'ready'`). */
  ready = true;
  /** Simulated duration of each failing call (a hung Redis hits commandTimeout). */
  onFail: () => void = () => {};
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

  isReady(): boolean {
    return this.ready;
  }

  async xadd(key: string, fields: readonly string[]): Promise<string> {
    this.calls++;
    this.attempts.push([...fields]);
    if (this.gate) await this.gate;
    if (this.failures > 0) {
      this.failures--;
      this.onFail();
      throw new Error(this.message);
    }
    const id = `${Date.parse('2026-10-20T00:00:00Z')}-${this.entries.length}`;
    this.entries.push({ key, fields: [...fields], id });
    return id;
  }
}

/** Fake monotonic clock: `sleep` and `FakeStream.onFail` advance it. */
function setup(options: StreamWriterOptions = {}) {
  const fake = new FakeStream();
  const sleeps: number[] = [];
  let ms = 0;
  const advance = (by: number) => (ms += by);
  const writer = new EventStreamWriter(fake, scope, {
    now: () => NOW,
    clock: () => ms,
    random: () => 0.999999,
    sleep: async (delay) => {
      sleeps.push(delay);
      advance(delay);
    },
    ...options,
  });
  return { fake, writer, sleeps, advance, elapsed: () => ms };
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
  it('uses lowercase per-account keys and keeps dead letters shared', async () => {
    const fake = new FakeStream();
    const a = new EventStreamWriter(fake, {
      ...scope,
      channelAccountId: scope.channelAccountId.toUpperCase(),
    });
    const otherId = randomUUID();
    const b = new EventStreamWriter(fake, { ...scope, channelAccountId: otherId });
    await a.appendRaw({});
    await b.appendRaw({});
    await a.appendRaw(undefined);
    expect(fake.entries.map((e) => e.key)).toEqual([
      zaloEventsStreamKey(scope.channelAccountId),
      zaloEventsStreamKey(otherId),
      DEAD_LETTER_STREAM,
    ]);
    await a.close();
    await b.close();
  });

  it('writes the raw payload with the trusted scope, ignoring any scope inside the payload', async () => {
    const { fake, writer } = setup({ newId: () => 'id-1' });
    const payload = { tenant_id: OTHER_TENANT, tenantId: OTHER_TENANT, data: { msgId: '7001' } };
    const ref = await writer.appendRaw(payload);

    expect(fake.entries).toHaveLength(1);
    expect(ref).toEqual({ id: fake.entries[0]!.id, appendId: 'id-1' });
    expect(fake.entries[0]!.key).toBe(zaloEventsStreamKey(scope.channelAccountId));
    expect(toMap(fake.entries[0]!.fields)).toEqual({
      v: '1',
      kind: 'raw',
      append_id: 'id-1',
      tenant_id: scope.tenantId,
      channel_account_id: scope.channelAccountId,
      channel_kind: 'zalo_personal',
      appended_at: NOW.toISOString(),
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

  it('accepts a full AccountScope (selfUid…) and writes only the stream scope fields', async () => {
    const fake = new FakeStream();
    for (const selfUid of ['uid-spa', undefined]) {
      const full: AccountScope = { ...scope, selfUid };
      await new EventStreamWriter(fake, full).appendRaw({});
    }
    for (const entry of fake.entries) {
      expect(toMap(entry.fields)).toMatchObject({
        tenant_id: scope.tenantId,
        channel_account_id: scope.channelAccountId,
        channel_kind: 'zalo_personal',
      });
      expect(entry.fields.join(' ')).not.toContain('uid-spa');
    }
    expect(fake.entries).toHaveLength(2);
  });

  it('writes the normalized event after its raw entry and references it by append_id', async () => {
    const ids = ['0193a6f0-abcd-7000-8000-000000000001', 'id-2'];
    const { fake, writer } = setup({ newId: () => ids.shift()! });
    const raw = await writer.appendRaw({ msgId: '7001' });
    const eventRef = await writer.appendEvent(event(), raw);

    expect(fake.entries.map((e) => toMap(e.fields).kind)).toEqual(['raw', 'event']);
    expect(fake.entries[1]!.id).toBe(eventRef.id);
    const { payload, ...fields } = toMap(fake.entries[1]!.fields);
    expect(fields).toEqual({
      v: '1',
      kind: 'event',
      append_id: 'id-2',
      tenant_id: scope.tenantId,
      channel_account_id: scope.channelAccountId,
      channel_kind: 'zalo_personal',
      appended_at: NOW.toISOString(),
      event_type: 'message',
      raw_append_id: '0193a6f0-abcd-7000-8000-000000000001',
      raw_id: raw.id,
    });
    expect(JSON.parse(payload!)).toEqual(event());
  });

  it('writes a status event without raw_id', async () => {
    const { fake, writer } = setup();
    await writer.appendEvent(statusEvent(), null);
    const fields = toMap(fake.entries[0]!.fields);
    expect(fields.event_type).toBe('status');
    expect(fields).not.toHaveProperty('raw_id');
    expect(fields).not.toHaveProperty('raw_append_id');
  });

  it.each([
    ['another tenant', { tenantId: OTHER_TENANT }],
    ['another account', { channelAccountId: OTHER_TENANT }],
  ])(
    'rejects an event for %s as scope_mismatch and stores nothing of it',
    async (_name, overrides) => {
      const { fake, writer } = setup();
      const raw = { id: '1-0', appendId: '0193a6f0-abcd-7000-8000-000000000001' };
      const foreign = event({ ...overrides, text: SECRET });
      const err = await writer.appendEvent(foreign, raw).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StreamWriteError);
      expect(err).toMatchObject({ code: 'scope_mismatch' });
      expect((err as Error).message).not.toContain(SECRET);
      expect((err as Error).cause).toBeUndefined();
      // Neither stream gets anything: the other tenant's payload is never stored under this scope.
      expect(fake.calls).toBe(0);
      expect(fake.entries).toHaveLength(0);
      expect(writer.pending).toBe(0);
      // A configuration fault, sticky like unavailable: later appends are refused with the same error.
      expect(writer.accepting).toBe(false);
      await expect(writer.appendRaw({ msgId: '7002' })).rejects.toBe(err);
      await expect(writer.appendEvent(event(), null)).rejects.toBe(err);
      expect(fake.calls).toBe(0);
    },
  );

  it.each([
    ['another tenant and a malformed raw ref', { tenantId: OTHER_TENANT }, {}],
    [
      'another account and a schema failure',
      { channelAccountId: OTHER_TENANT, threadId: undefined },
      null,
    ],
    [
      'another tenant in upper case and an unknown type',
      { tenantId: OTHER_TENANT.toUpperCase(), type: 'reaction' },
      null,
    ],
    ['a tenantId that is not a UUID', { tenantId: 'tenant-1' }, null],
  ])(
    'rejects an event for %s as scope_mismatch before any dead-letter path',
    async (_name, overrides, raw) => {
      const { fake, writer } = setup();
      const foreign = event({ ...overrides, text: SECRET });
      let promise: Promise<StreamEntryRef> | undefined;
      expect(
        () => (promise = writer.appendEvent(foreign, raw as unknown as StreamEntryRef | null)),
      ).not.toThrow();
      const err = await promise!.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StreamWriteError);
      expect(err).toMatchObject({ code: 'scope_mismatch' });
      expect((err as Error).message).not.toContain(SECRET);
      expect(fake.calls).toBe(0);
      expect(fake.entries).toHaveLength(0);
      expect(writer.accepting).toBe(false);
    },
  );

  it('dead-letters an own-scope event that fails the schema', async () => {
    const { fake, writer } = setup();
    const ref = await writer.appendEvent(event({ threadId: undefined }), null);
    expect(ref.deadLetter).toBe('invalid_event');
    expect(fake.entries.map((e) => e.key)).toEqual([DEAD_LETTER_STREAM]);
    expect(toMap(fake.entries[0]!.fields)).toMatchObject({
      tenant_id: scope.tenantId,
      channel_account_id: scope.channelAccountId,
      error_code: 'invalid_event',
    });
    expect(writer.accepting).toBe(true);
  });

  it('dead-letters an event whose scope cannot be read (cannot tell, no foreign tenant)', async () => {
    const { fake, writer } = setup();
    const unreadable = Object.defineProperty(event(), 'tenantId', {
      enumerable: true,
      get: () => {
        throw new Error(SECRET);
      },
    });
    const ref = await writer.appendEvent(unreadable, null);
    expect(ref.deadLetter).toBe('invalid_event');
    expect(fake.entries.map((e) => e.key)).toEqual([DEAD_LETTER_STREAM]);
    expect(JSON.parse(toMap(fake.entries[0]!.fields).payload!)).toMatchObject({
      tenantId: { $type: 'unreadable' },
    });
    expect(fake.entries[0]!.fields.join(' ')).not.toContain(SECRET);
    expect(writer.accepting).toBe(true);
  });

  it('lets appends accepted before a scope_mismatch finish', async () => {
    const { fake, writer } = setup();
    const before = writer.appendRaw({ msgId: '7001' });
    const foreign = writer.appendEvent(event({ tenantId: OTHER_TENANT }), null);
    await expect(foreign).rejects.toMatchObject({ code: 'scope_mismatch' });
    const ref = await before;
    expect(ref.id).toBe(fake.entries[0]!.id);
    expect(fake.entries.map((e) => [e.key, toMap(e.fields).kind])).toEqual([
      [zaloEventsStreamKey(scope.channelAccountId), 'raw'],
    ]);
    await writer.close();
  });

  it.each([
    ['a missing threadId', { threadId: undefined }],
    ['an unknown type', { type: 'reaction' }],
    ['a tenantId that is not a string', { tenantId: 42 }],
  ])('dead-letters an event with %s as invalid_event, code only', async (_name, overrides) => {
    const { fake, writer } = setup();
    const ref = await writer.appendEvent(event(overrides), null);
    expect(ref.deadLetter).toBe('invalid_event');
    expect(fake.entries.map((e) => e.key)).toEqual([DEAD_LETTER_STREAM]);
    const fields = toMap(fake.entries[0]!.fields);
    expect(Object.keys(fields)).toEqual([
      ...['v', 'kind', 'append_id', 'tenant_id', 'channel_account_id', 'channel_kind'],
      ...['appended_at', 'error_code', 'payload'],
    ]);
    expect(fields.error_code).toBe('invalid_event');
    // The event as given (undefined tagged), so a normalizer bug can be replayed.
    const payload = JSON.parse(fields.payload!) as Record<string, unknown>;
    expect(payload.text).toBe('Chào spa');
    if ('threadId' in overrides) expect(payload.threadId).toEqual({ $type: 'undefined' });
  });

  it('compares UUIDs case-insensitively and stores them lowercase', async () => {
    const upper = {
      ...scope,
      tenantId: scope.tenantId.toUpperCase(),
      channelAccountId: scope.channelAccountId.toUpperCase(),
    };
    const fake = new FakeStream();
    const writer = new EventStreamWriter(fake, upper);
    await writer.appendEvent(event(), null);
    await writer.appendEvent(event({ tenantId: upper.tenantId }), null);
    for (const entry of fake.entries) {
      expect(toMap(entry.fields)).toMatchObject({
        tenant_id: scope.tenantId,
        channel_account_id: scope.channelAccountId,
      });
    }
    expect(fake.entries).toHaveLength(2);
  });

  it('writes plain JSON exactly: class instances by own keys, Dates as ISO strings', async () => {
    const { fake, writer } = setup();
    class UserMessage {
      type = 0;
      data = { msgId: '7001', content: 'xin chào', quote: null, ok: true, n: [1.5, -2] };
    }
    await writer.appendRaw(new UserMessage());
    await writer.appendRaw({ at: new Date(NOW) });
    expect(fake.entries.map((e) => toMap(e.fields).payload)).toEqual([
      '{"type":0,"data":{"msgId":"7001","content":"xin chào","quote":null,"ok":true,"n":[1.5,-2]}}',
      `{"at":"${NOW.toISOString()}"}`,
    ]);
  });

  it('writes the payload with the same lowercase UUIDs as the header', async () => {
    const { fake, writer } = setup();
    const commandId = '0193A6F0-0000-7000-8000-0000000000CC';
    await writer.appendEvent(
      event({
        tenantId: scope.tenantId.toUpperCase(),
        channelAccountId: scope.channelAccountId.toUpperCase(),
        direction: 'outbound',
        origin: 'staff',
        externalMessageId: commandId,
      }),
      null,
    );
    const payload = JSON.parse(toMap(fake.entries[0]!.fields).payload!) as Record<string, unknown>;
    expect(payload).toMatchObject({
      tenantId: scope.tenantId,
      channelAccountId: scope.channelAccountId,
      origin: 'staff',
      externalMessageId: commandId.toLowerCase(),
    });
  });

  const revoked = () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };
  it.each([
    [
      'a circular payload',
      () => ((o: Record<string, unknown>) => ((o.self = o), o))({}),
      { self: { $type: 'cycle' } },
    ],
    ['undefined', () => undefined, { $type: 'undefined' }],
    [
      'undefined in an array',
      () => ({ ids: ['1', undefined] }),
      { ids: ['1', { $type: 'undefined' }] },
    ],
    [
      'a hole in an array',
      () => ({ ids: ['1', , '3'] }), // eslint-disable-line no-sparse-arrays
      { ids: ['1', { $type: 'undefined' }, '3'] },
    ],
    ['a boxed string', () => ({ s: new String(SECRET) }), { s: { $type: 'String' } }],
    [
      'an ArrayBuffer',
      () => ({ b: new Uint8Array([1, 2]).buffer }),
      { b: { $type: 'bytes', value: 'AQI=' } },
    ],
    ['a RegExp', () => ({ r: new RegExp(SECRET) }), { r: { $type: 'RegExp' } }],
    ['a WeakMap', () => ({ w: new WeakMap() }), { w: { $type: 'WeakMap' } }],
    ['a WeakSet', () => ({ w: new WeakSet() }), { w: { $type: 'WeakSet' } }],
    ['a Promise', () => ({ p: Promise.resolve(SECRET) }), { p: { $type: 'Promise' } }],
    ['a function', () => ({ f: () => SECRET }), { f: { $type: 'function' } }],
    ['a symbol', () => ({ s: Symbol(SECRET) }), { s: { $type: 'symbol' } }],
    [
      'a bigint',
      () => ({ msgId: 12345678901234567890n }),
      { msgId: { $type: 'bigint', value: '12345678901234567890' } },
    ],
    ['NaN', () => ({ n: Number.NaN }), { n: { $type: 'number', value: 'NaN' } }],
    [
      'Infinity',
      () => ({ n: Number.POSITIVE_INFINITY }),
      { n: { $type: 'number', value: 'Infinity' } },
    ],
    [
      'a Map',
      () => ({ m: new Map([['k', 1n]]) }),
      { m: { $type: 'Map', value: [['k', { $type: 'bigint', value: '1' }]] } },
    ],
    ['a Set', () => ({ s: new Set(['a']) }), { s: { $type: 'Set', value: ['a'] } }],
    ['a Buffer', () => ({ b: Buffer.from('abc') }), { b: { $type: 'bytes', value: 'YWJj' } }],
    [
      'a Uint8Array',
      () => ({ b: new Uint8Array([1, 2]) }),
      { b: { $type: 'bytes', value: 'AQI=' } },
    ],
    [
      'an Error',
      () => ({ e: new Error(SECRET) }),
      { e: { $type: 'Error', value: { errorType: 'Error' } } },
    ],
    ['an invalid Date', () => ({ d: new Date(Number.NaN) }), { d: { $type: 'Date', value: null } }],
    [
      'a custom toJSON',
      () => ({ x: { toJSON: () => SECRET } }),
      { x: { toJSON: { $type: 'function' } } },
    ],
    [
      'a throwing getter',
      () => ({
        ok: 1,
        get x() {
          throw new Error(SECRET);
        },
      }),
      { ok: 1, x: { $type: 'unreadable' } },
    ],
    ['a revoked Proxy', () => ({ p: revoked() }), { p: { $type: 'unreadable' } }],
  ])('dead-letters %s as unserializable, tagged, and keeps going', async (_name, make, tagged) => {
    const { fake, writer } = setup();
    const ref = await writer.appendRaw(make());
    expect(ref.deadLetter).toBe('unserializable');
    expect(fake.entries[0]!.key).toBe(DEAD_LETTER_STREAM);
    const fields = toMap(fake.entries[0]!.fields);
    expect(fields).toMatchObject({ kind: 'raw', error_code: 'unserializable' });
    expect(JSON.parse(fields.payload!)).toEqual(tagged);
    // No function source, symbol description or error message in the record.
    expect(fake.entries[0]!.fields.join(' ')).not.toContain(SECRET);
    // Deterministic per payload: the writer keeps accepting and writes the next one normally.
    expect(writer.accepting).toBe(true);
    const next = await writer.appendRaw({ n: 1 });
    expect(next.deadLetter).toBeUndefined();
    expect(fake.entries.map((e) => e.key)).toEqual([
      DEAD_LETTER_STREAM,
      zaloEventsStreamKey(scope.channelAccountId),
    ]);
  });

  it('omits undefined properties like JSON.stringify (nothing lost) and round-trips', async () => {
    const { fake, writer } = setup();
    const payload = {
      msgId: '1',
      text: undefined,
      data: { quote: undefined, n: [{ a: undefined }] },
    };
    await writer.appendRaw(payload);
    const written = toMap(fake.entries[0]!.fields).payload!;
    expect(written).toBe('{"msgId":"1","data":{"n":[{}]}}');
    expect(written).toBe(JSON.stringify(payload));
    expect(JSON.parse(written)).toEqual(payload); // toEqual ignores undefined properties
  });

  it('writes a status event whose parsed form keeps selfUid: undefined (taken_over)', async () => {
    const { fake, writer } = setup();
    const status = { ...statusEvent(), state: 'taken_over', closeCode: 3000, selfUid: undefined };
    await writer.appendEvent(status as InboundEvent, null);
    expect(fake.entries).toHaveLength(1);
    const payload = JSON.parse(toMap(fake.entries[0]!.fields).payload!) as Record<string, unknown>;
    expect(payload).toMatchObject({ type: 'status', state: 'taken_over' });
    expect(payload).not.toHaveProperty('selfUid');
  });

  it('reads each property once: a getter runs once and its fresh object is written', async () => {
    const { fake, writer } = setup();
    let reads = 0;
    await writer.appendRaw({
      get data() {
        reads++;
        return { msgId: `m${reads}` };
      },
    });
    expect(reads).toBe(1);
    expect(toMap(fake.entries[0]!.fields).payload).toBe('{"data":{"msgId":"m1"}}');
  });

  it('keeps an own __proto__ key as data', async () => {
    const { fake, writer } = setup();
    await writer.appendRaw(JSON.parse('{"__proto__":{"x":1},"a":2}') as unknown);
    expect(toMap(fake.entries[0]!.fields).payload).toBe('{"__proto__":{"x":1},"a":2}');
  });

  it.each([
    ['newId', { newId: () => { throw new Error(SECRET); } }], // prettier-ignore
    ['now', { now: () => { throw new Error(SECRET); } }], // prettier-ignore
  ])('never throws synchronously when %s throws: rejects with a code', async (_name, options) => {
    const { fake, writer } = setup(options);
    let promise: Promise<unknown> | undefined;
    expect(() => (promise = writer.appendRaw({}))).not.toThrow();
    const err = await rejection(promise!);
    expect(err.code).toBe('unavailable');
    expect(err.message).not.toContain(SECRET);
    expect(fake.calls).toBe(0);
  });

  it('marks an event whose raw entry was dead-lettered with raw_dead_id, never raw_id', async () => {
    const { fake, writer } = setup({ newId: undefined });
    const raw = await writer.appendRaw({ msgId: '7001', extra: new Map() });
    expect(raw.deadLetter).toBe('unserializable');
    const ev = await writer.appendEvent(event(), raw);
    expect(ev.deadLetter).toBeUndefined();
    expect(fake.entries.map((e) => e.key)).toEqual([
      DEAD_LETTER_STREAM,
      zaloEventsStreamKey(scope.channelAccountId),
    ]);
    expect(toMap(fake.entries[0]!.fields).append_id).toBe(raw.appendId);
    const fields = toMap(fake.entries[1]!.fields);
    expect(fields).toMatchObject({ raw_append_id: raw.appendId, raw_dead_id: raw.id });
    expect(fields).not.toHaveProperty('raw_id');
    // A dead-lettered event keeps the same join metadata.
    await writer.appendEvent(event({ type: 'reaction' }), raw);
    expect(toMap(fake.entries[2]!.fields)).toMatchObject({
      error_code: 'invalid_event',
      raw_append_id: raw.appendId,
      raw_dead_id: raw.id,
    });
    expect(toMap(fake.entries[2]!.fields)).not.toHaveProperty('raw_id');
  });

  it.each([
    [
      'a throwing getter',
      () =>
        Object.defineProperty(event(), 'text', {
          enumerable: true,
          get: () => {
            throw new Error(SECRET);
          },
        }),
      { text: { $type: 'unreadable' } },
    ],
    [
      'a revoked Proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable(event(), {});
        revoke();
        return proxy;
      },
      { $type: 'unreadable' },
    ],
  ])('dead-letters an event with %s as invalid_event', async (_name, make, payload) => {
    const { fake, writer } = setup();
    let promise: Promise<StreamEntryRef> | undefined;
    expect(() => (promise = writer.appendEvent(make() as InboundEvent, null))).not.toThrow();
    expect((await promise!).deadLetter).toBe('invalid_event');
    expect(fake.entries[0]!.key).toBe(DEAD_LETTER_STREAM);
    expect(JSON.parse(toMap(fake.entries[0]!.fields).payload!)).toMatchObject(payload);
    expect(fake.entries[0]!.fields.join(' ')).not.toContain(SECRET);
    expect(writer.accepting).toBe(true);
  });

  it.each([
    ['undefined', () => undefined],
    ['a number', () => 42],
    ['an object without ids', () => ({})],
    [
      'a throwing getter',
      () => ({
        id: '1-0',
        get appendId(): string {
          throw new Error(SECRET);
        },
      }),
    ],
    [
      'a revoked Proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable({ id: '1-0', appendId: 'a' }, {});
        revoke();
        return proxy;
      },
    ],
  ])('never throws synchronously on %s as the raw ref: invalid_event', async (_name, make) => {
    const { fake, writer } = setup();
    let promise: Promise<StreamEntryRef> | undefined;
    const bad = make() as unknown as StreamEntryRef;
    expect(() => (promise = writer.appendEvent(event(), bad))).not.toThrow();
    expect((await promise!).deadLetter).toBe('invalid_event');
    const fields = toMap(fake.entries[0]!.fields);
    expect(fields).not.toHaveProperty('raw_append_id');
    expect(JSON.parse(fields.payload!)).toEqual(event());
  });

  it('keeps an own __proto__ key in the dead-letter encoding', async () => {
    const { fake, writer } = setup();
    const payload = JSON.parse('{"__proto__":{"x":1},"a":2}') as Record<string, unknown>;
    payload.m = new Set([1]);
    expect((await writer.appendRaw(payload)).deadLetter).toBe('unserializable');
    const written = toMap(fake.entries[0]!.fields).payload!;
    expect(written).toBe('{"__proto__":{"x":1},"a":2,"m":{"$type":"Set","value":[1]}}');
    expect(Object.keys(JSON.parse(written) as object)).toContain('__proto__');
  });

  it('retries a dead-letter write like any other and fails unavailable if Redis stays down', async () => {
    const { fake, writer } = setup({ retryDeadlineMs: 1000 });
    fake.fail(2);
    expect((await writer.appendRaw({ m: new Set() })).deadLetter).toBe('unserializable');
    expect(fake.calls).toBe(3);
    fake.fail(100);
    expect((await rejection(writer.appendRaw({ m: new Set() }))).code).toBe('unavailable');
    expect(writer.accepting).toBe(false);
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
    expect(ids.map((ref) => ref.id)).toEqual(fake.entries.map((e) => e.id));
  });

  it('gives each append its own UUID v7 append_id by default', async () => {
    const { fake, writer } = setup({ newId: undefined });
    await writer.appendRaw({ n: 1 });
    await writer.appendEvent(event(), null);
    const ids = fake.entries.map((e) => toMap(e.fields).append_id);
    for (const id of ids) expect(id).toMatch(UUID_V7);
    expect(new Set(ids).size).toBe(2);
  });
});

describe('EventStreamWriter normalization rejections', () => {
  const RAW: StreamEntryRef = { id: '1-0', appendId: '0193a6f0-abcd-7000-8000-000000000001' };

  it('records rejection_code and the raw reference under the writer scope, no payload', async () => {
    const { fake, writer } = setup({ newId: undefined });
    const raw = await writer.appendRaw({ msgId: null, text: SECRET });
    const ref = await writer.appendRejection('missing_msg_id', raw);
    expect(ref).toEqual({
      id: fake.entries[1]!.id,
      appendId: expect.stringMatching(UUID_V7) as string,
      kind: 'rejection',
    });
    expect(fake.entries.map((e) => e.key)).toEqual([
      zaloEventsStreamKey(scope.channelAccountId),
      DEAD_LETTER_STREAM,
    ]);
    const fields = toMap(fake.entries[1]!.fields);
    expect(fields).toEqual({
      v: '1',
      kind: 'rejection',
      append_id: ref.appendId,
      tenant_id: scope.tenantId,
      channel_account_id: scope.channelAccountId,
      channel_kind: scope.kind,
      appended_at: NOW.toISOString(),
      rejection_code: 'missing_msg_id',
      raw_append_id: raw.appendId,
      raw_id: raw.id,
    });
    // Item 5 fields stay reserved for payload dead-letters.
    expect(fields).not.toHaveProperty('error_code');
    expect(fields).not.toHaveProperty('payload');
    expect(fake.entries[1]!.fields.join(' ')).not.toContain(SECRET);
    expect(writer.accepting).toBe(true);
  });

  it.each(NORMALIZE_REJECTIONS.map((r) => [r]))('accepts the normalizer code %s', async (r) => {
    const { fake, writer } = setup();
    await writer.appendRejection(r, RAW);
    expect(toMap(fake.entries[0]!.fields).rejection_code).toBe(r);
  });

  it('references a dead-lettered raw entry by raw_dead_id', async () => {
    const { fake, writer } = setup();
    const raw = await writer.appendRaw({ m: new Set() });
    await writer.appendRejection('schema_mismatch', raw);
    const fields = toMap(fake.entries[1]!.fields);
    expect(fields).toMatchObject({ rejection_code: 'schema_mismatch', raw_dead_id: raw.id });
    expect(fields).not.toHaveProperty('raw_id');
  });

  it.each([
    ['payload text (a phone number)', 'p0912345678', RAW],
    ['snake_case text that is not a normalizer code', 'nguyen_van_a', RAW],
    ['a dead-letter code', 'invalid_event', RAW],
    ['another dead-letter code', 'unserializable', RAW],
    ['a missing code', undefined, RAW],
    ['no raw reference', 'missing_msg_id', null],
    ['a malformed raw reference', 'missing_msg_id', { id: 1 }],
    ['a rejection ref as raw reference', 'missing_msg_id', { ...RAW, kind: 'rejection' }],
    [
      'a raw reference with a throwing getter',
      'missing_msg_id',
      Object.defineProperty({ id: '1-0' }, 'appendId', {
        get: () => {
          throw new Error(SECRET);
        },
      }),
    ],
  ])('rejects %s as invalid_rejection and writes nothing', async (_n, reason, raw) => {
    const { fake, writer } = setup();
    let promise: Promise<unknown> | undefined;
    expect(
      () =>
        (promise = writer.appendRejection(
          reason as NormalizeRejection,
          raw as unknown as StreamEntryRef,
        )),
    ).not.toThrow();
    const err = await rejection(promise!);
    expect(err.code).toBe('invalid_rejection');
    expect(err.message).not.toContain(SECRET);
    expect(fake.calls).toBe(0);
    // A caller bug, not a configuration fault: the writer keeps accepting.
    expect(writer.accepting).toBe(true);
    await writer.appendRejection('missing_msg_id', RAW);
    expect(fake.entries).toHaveLength(1);
  });

  it('keeps rejection refs and raw refs apart at compile time and at run time', async () => {
    const { fake, writer } = setup();
    const raw = await writer.appendRaw({ msgId: null });
    const rejected = await writer.appendRejection('missing_msg_id', raw);
    // @ts-expect-error a RejectionRef is not a raw reference
    const asRaw: StreamEntryRef = rejected;
    // @ts-expect-error a raw reference is not a RejectionRef
    const asRejection: RejectionRef = raw;
    expect(asRejection).toBe(raw);
    // @ts-expect-error appendRejection takes a normalizer code only
    await expect(writer.appendRejection('p0912345678', raw)).rejects.toMatchObject({
      code: 'invalid_rejection',
    });
    // Forced through anyway, the event is dead-lettered instead of pointing raw_id at the dead stream.
    expect((await writer.appendEvent(event(), asRaw)).deadLetter).toBe('invalid_event');
    expect(toMap(fake.entries[2]!.fields)).not.toHaveProperty('raw_id');
  });

  it('refuses a rejection once the writer is closed', async () => {
    const { writer } = setup();
    await writer.close();
    expect((await rejection(writer.appendRejection('missing_msg_id', RAW))).code).toBe('closed');
  });

  it('never resolves when the dead-letter write fails: unavailable, sticky', async () => {
    const { fake, writer } = setup({ retryDeadlineMs: 1000 });
    const raw = await writer.appendRaw({ msgId: null });
    fake.fail(100);
    const err = await rejection(writer.appendRejection('missing_msg_id', raw));
    expect(err.code).toBe('unavailable');
    expect(err.message).not.toContain(SECRET);
    expect(fake.entries.map((e) => e.key)).toEqual([zaloEventsStreamKey(scope.channelAccountId)]);
    expect(writer.accepting).toBe(false);
  });

  it('retries a failing dead-letter write with the same append_id', async () => {
    const { fake, writer } = setup();
    fake.fail(2);
    const ref = await writer.appendRejection('missing_msg_id', RAW);
    expect(fake.attempts.map((f) => toMap(f).append_id)).toEqual([
      ref.appendId,
      ref.appendId,
      ref.appendId,
    ]);
    expect(fake.entries).toHaveLength(1);
  });
});

describe('EventStreamWriter retry', () => {
  it('retries a failing XADD with doubling, capped backoff and then resolves', async () => {
    const { fake, writer, sleeps } = setup({ baseDelayMs: 100, maxDelayMs: 300 });
    fake.fail(4);
    const { id } = await writer.appendRaw({ a: 1 });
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

  it('reuses the same append_id for every retry of one append', async () => {
    const { fake, writer } = setup({ newId: undefined });
    fake.fail(3);
    await writer.appendRaw({ n: 1 });
    expect(fake.attempts).toHaveLength(4);
    expect(new Set(fake.attempts.map((f) => toMap(f).append_id)).size).toBe(1);
  });

  it('references a retried raw entry by its append_id, which an applied-but-timed-out attempt shares', async () => {
    const { fake, writer } = setup({ newId: undefined });
    fake.fail(2); // e.g. the first XADDs timed out on the client but may have been applied
    const raw = await writer.appendRaw({ msgId: '7001' });
    await writer.appendEvent(event(), raw);
    const rawAppendId = toMap(fake.attempts[0]!).append_id;
    expect(raw.appendId).toBe(rawAppendId);
    expect(toMap(fake.entries[1]!.fields)).toMatchObject({
      raw_append_id: rawAppendId,
      raw_id: raw.id,
    });
  });

  it('survives a ~25 s not-ready phase (Valkey LOADING) without spending the retry budget', async () => {
    const { fake, writer, elapsed } = setup();
    fake.ready = false;
    fake.fail(10_000, 'LOADING Redis is loading the dataset in memory');
    fake.onFail = () => {
      if (elapsed() >= 25_000) {
        fake.ready = true;
        fake.fail(0);
      }
    };
    const { id } = await writer.appendRaw({ n: 1 });
    expect(id).toBe(fake.entries[0]!.id);
    expect(elapsed()).toBeGreaterThan(25_000);
  });

  it('bounds a client that never becomes ready by readyTimeoutMs + retryDeadlineMs', async () => {
    const { fake, writer, elapsed } = setup({ readyTimeoutMs: 5000, retryDeadlineMs: 1000 });
    fake.ready = false;
    fake.fail(10_000);
    expect((await rejection(writer.appendRaw({}))).code).toBe('unavailable');
    expect(elapsed()).toBeGreaterThan(1000);
    expect(elapsed()).toBeLessThanOrEqual(5000 + 1000);
    expect(writer.accepting).toBe(false);
  });

  it('wraps any other failure (an injected sleep threw) as a sticky unavailable', async () => {
    const { fake, writer } = setup({
      sleep: () => Promise.reject(new TypeError(`boom ${SECRET}`)),
    });
    fake.fail(1);
    const err = await rejection(writer.appendRaw({}));
    expect(err.code).toBe('unavailable');
    expect(err.message).toBe('append failed');
    expect(errorFields(err).causes).toEqual([{ errorType: 'TypeError', code: undefined }]);
    expect((await rejection(writer.appendRaw({}))).code).toBe('unavailable');
  });

  it.each([
    ['a revoked Proxy', () => Proxy.revocable({}, {}), true],
    [
      'an error whose getters throw',
      () => ({
        proxy: Object.defineProperties(new Error(), {
          code: {
            get: () => {
              throw new Error(SECRET);
            },
          },
          name: {
            get: () => {
              throw new Error(SECRET);
            },
          },
        }),
        revoke: () => {},
      }),
      false,
    ],
  ])('settles every pending append when the failure is %s', async (_name, make, isRevoked) => {
    const { proxy, revoke } = make();
    if (isRevoked) revoke();
    let calls = 0;
    const client: StreamClient = {
      xadd: () => {
        calls++;
        return Promise.reject(proxy);
      },
      isReady: () => true,
    };
    // The injected sleep rejects with the same value: it reaches the pump's catch unwrapped.
    const writer = new EventStreamWriter(client, scope, { sleep: () => Promise.reject(proxy) });
    const results = await Promise.allSettled([1, 2, 3].map((i) => writer.appendRaw({ i })));
    for (const r of results) {
      expect(r.status).toBe('rejected');
      const err = (r as PromiseRejectedResult).reason as StreamWriteError;
      expect(err.code).toBe('unavailable');
      expect(err.message).not.toContain(SECRET);
    }
    expect(calls).toBeGreaterThan(0);
    expect((await rejection(writer.appendRaw({}))).code).toBe('unavailable');
    await writer.close();
  });

  it('waits out a client that is not ready yet instead of failing at once', async () => {
    const { fake, writer, elapsed } = setup();
    fake.fail(5, "Stream isn't writeable and enableOfflineQueue options is false");
    await writer.appendRaw({ n: 1 });
    expect(fake.calls).toBe(6);
    expect(elapsed()).toBeLessThan(10_000);
  });

  it('rejects with unavailable at the deadline without leaking the Redis error text', async () => {
    const { fake, writer, elapsed } = setup({
      retryDeadlineMs: 1000,
      baseDelayMs: 100,
      maxDelayMs: 300,
    });
    fake.fail(100);
    const err = await rejection(writer.appendRaw({ text: 'hello' }));
    expect(err.code).toBe('unavailable');
    expect(err.message).toBe('XADD kept failing');
    expect(err.message).not.toContain(SECRET);
    expect(fake.calls).toBe(5);
    expect(elapsed()).toBeLessThanOrEqual(1000);
    expect(fake.entries).toHaveLength(0);
  });

  it('bounds the total wait by retryDeadlineMs + one command timeout when Redis hangs', async () => {
    const { fake, writer, advance, elapsed } = setup();
    fake.onFail = () => advance(2000); // every attempt runs into commandTimeout
    fake.fail(100);
    expect((await rejection(writer.appendRaw({}))).code).toBe('unavailable');
    expect(elapsed()).toBeLessThanOrEqual(10_000 + 2000);
  });

  it('fails every queued append once Redis stays down, then refuses all later ones', async () => {
    const { fake, writer } = setup({ retryDeadlineMs: 500 });
    fake.fail(100);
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

    // Redis is back, but nothing may be written after the lost entries (no gap).
    fake.fail(0);
    const calls = fake.calls;
    expect(writer.accepting).toBe(false);
    expect((await rejection(writer.appendRaw({ n: 4 }))).code).toBe('unavailable');
    expect((await rejection(writer.appendEvent(event(), null))).code).toBe('unavailable');
    expect(fake.calls).toBe(calls);
    expect(fake.entries).toHaveLength(0);
    await expect(writer.close()).resolves.toBeUndefined();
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

  it('close() resolves at the retry deadline even when Redis is down', async () => {
    const { fake, writer, elapsed } = setup({ retryDeadlineMs: 500 });
    fake.fail(100);
    const append = writer.appendRaw({});
    await writer.close();
    expect((await rejection(append)).code).toBe('unavailable');
    expect(elapsed()).toBeLessThanOrEqual(500);
  });

  it('close() on an idle writer resolves at once', async () => {
    const { writer } = setup();
    await expect(writer.close()).resolves.toBeUndefined();
  });
});

/** Injected admission timers on their own fake time: `advance` fires what falls due, in order. */
function fakeTimers() {
  let now = 0;
  const steps: number[] = [];
  const pending = new Map<number, { fire: () => void; due: number }>();
  let cancelThrows = false;
  const timer = (fire: () => void, ms: number) => {
    const i = steps.push(ms) - 1;
    pending.set(i, { fire, due: now + ms });
    return () => {
      pending.delete(i);
      if (cancelThrows) throw new Error('cancel failed');
    };
  };
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = [...pending].filter(([, t]) => t.due <= until);
      const next = due.sort((x, y) => x[1].due - y[1].due)[0];
      if (!next) break;
      pending.delete(next[0]);
      now = next[1].due;
      next[1].fire();
    }
    now = until;
  };
  return {
    timer,
    steps,
    advance,
    now: () => now,
    active: () => pending.size,
    throwOnCancel: () => (cancelThrows = true),
  };
}

const STALL_MS = 30_000 + 10_000 + 2000 + 10_000; // entry worst case + margin, by default

function admissionSetup(options: StreamWriterOptions = {}) {
  const timers = fakeTimers();
  const ctx = setup({
    maxPending: 1,
    timer: timers.timer,
    clock: timers.now,
    sleep: async (delay) => timers.advance(delay),
    ...options,
  });
  const payloads = () => ctx.fake.entries.map((e) => toMap(e.fields).payload);
  return { ...ctx, timers, payloads };
}

describe('EventStreamWriter admission', () => {
  it('runs the producer at once on a free slot', async () => {
    const { writer, payloads } = admissionSetup();
    let ran = false;
    const admitted = writer.admit(() => {
      ran = true;
      return writer.appendRaw({ n: 1 });
    });
    expect(ran).toBe(true);
    await (
      await admitted
    ).written;
    expect(payloads()).toEqual(['{"n":1}']);
  });

  it('waits for a slot instead of backpressure, then writes once (maxPending=1)', async () => {
    const { fake, writer, timers, payloads } = admissionSetup();
    fake.block();
    const first = writer.appendRaw({ n: 1 });
    const produce = vi.fn(() => writer.appendRaw({ n: 2 }));
    const admitted = writer.admit(produce);
    await Promise.resolve();
    expect(produce).not.toHaveBeenCalled();
    expect(writer.admissionWaiters).toBe(1);
    expect(writer.pending).toBe(1);

    fake.release();
    const { written } = await admitted;
    await Promise.all([first, written]);
    expect(produce).toHaveBeenCalledTimes(1);
    expect(fake.calls).toBe(2); // no duplicate enqueue, no refused probe
    expect(payloads()).toEqual(['{"n":1}', '{"n":2}']);
    expect(writer.admissionWaiters).toBe(0);
    expect(timers.active()).toBe(0);
  });

  it('admits waiters in FIFO order', async () => {
    const { fake, writer, timers, payloads } = admissionSetup();
    fake.block();
    const first = writer.appendRaw({ n: 0 });
    const order: number[] = [];
    const admitted = [1, 2, 3].map((n) =>
      writer.admit(() => {
        order.push(n);
        return writer.appendRaw({ n });
      }),
    );
    expect(timers.steps).toEqual([STALL_MS]); // one stall timer for all waiters
    fake.release();
    await first;
    const written = await Promise.all(admitted);
    await Promise.all(written.map((a) => a.written));
    expect(order).toEqual([1, 2, 3]);
    expect(payloads()).toEqual(['{"n":0}', '{"n":1}', '{"n":2}', '{"n":3}']);
    expect(timers.active()).toBe(0);
  });

  it('wakes the oldest waiter in the same turn, before any later producer can take its slot', async () => {
    const { fake, writer, payloads } = admissionSetup();
    fake.block();
    const events: string[] = [];
    const first = writer.appendRaw({ n: 0 });
    const a = writer.admit(() => {
      events.push('A runs');
      return writer.appendRaw({ n: 'A' });
    });
    let stolen: Promise<StreamEntryRef> | undefined;
    let b: ReturnType<typeof writer.admit<StreamEntryRef>> | undefined;
    const late = first.then(() => {
      // The earliest any other code runs after the slot freed: A already holds it.
      events.push('first resolved');
      stolen = writer.appendRaw({ n: 'thief' });
      b = writer.admit(() => writer.appendRaw({ n: 'B' }));
      expect(writer.admissionWaiters).toBe(1);
    });
    fake.release();
    await late;
    expect(events).toEqual(['A runs', 'first resolved']);
    expect((await rejection(stolen!)).code).toBe('backpressure');
    await (
      await a
    ).written;
    await (
      await b!
    ).written;
    expect(payloads()).toEqual(['{"n":0}', '{"n":"A"}', '{"n":"B"}']);
  });

  it('passes a slot left unused by a refused producer on to the next waiter', async () => {
    const { fake, writer, payloads } = admissionSetup();
    fake.block();
    const first = writer.appendRaw({ n: 0 });
    const bad = writer.admit(() =>
      writer.appendRejection('not-a-code' as NormalizeRejection, { id: '1-0', appendId: 'x' }),
    );
    const good = writer.admit(() => writer.appendRaw({ n: 1 }));
    fake.release();
    await first;
    expect((await rejection((await bad).written)).code).toBe('invalid_rejection');
    await (
      await good
    ).written;
    expect(payloads()).toEqual(['{"n":0}', '{"n":1}']);
  });

  it('rejects an async producer with invalid_admission, not sticky', async () => {
    const { fake, writer, payloads } = admissionSetup({ maxPending: 2 });
    fake.block();
    const first = writer.appendRaw({ n: 0 });
    let late: Promise<StreamEntryRef> | undefined;
    const asyncProducer = writer.admit(async () => {
      await Promise.resolve();
      late = writer.appendRaw({ n: 'late' });
      return late;
    });
    const filler = writer.appendRaw({ n: 1 }); // the queue is full again
    expect((await rejection(asyncProducer)).code).toBe('invalid_admission');
    await new Promise((resolve) => setImmediate(resolve)); // let the producer's late append run
    expect((await rejection(late!)).code).toBe('backpressure');

    const next = writer.admit(() => writer.appendRaw({ n: 2 }));
    fake.release();
    await Promise.all([first, filler]);
    await (
      await next
    ).written;
    expect(payloads()).toEqual(['{"n":0}', '{"n":1}', '{"n":2}']);
    expect(writer.accepting).toBe(true);
  });

  it('fails sticky with invalid_admission when a producer appends twice; both stay observed', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { fake, writer, payloads } = admissionSetup({ maxPending: 3, retryDeadlineMs: 500 });
      fake.block();
      const first = writer.appendRaw({ n: 0 });
      const twice = writer.admit(() => {
        void writer.appendRaw({ n: 'x' });
        return writer.appendRaw({ n: 'y' });
      });
      expect((await rejection(twice)).code).toBe('invalid_admission');
      expect((await rejection(writer.appendRaw({}))).code).toBe('invalid_admission');
      fake.release();
      await first;
      await writer.close();
      expect(payloads()).toEqual(['{"n":0}', '{"n":"x"}', '{"n":"y"}']); // queued ones still written

      const down = admissionSetup({ maxPending: 3, retryDeadlineMs: 500 });
      down.fake.fail(100);
      const admitted = down.writer.admit(() => {
        void down.writer.appendRaw({ n: 'x' });
        return down.writer.appendRaw({ n: 'y' });
      });
      expect((await rejection(admitted)).code).toBe('invalid_admission');
      await down.writer.close(); // both appends fail with nobody awaiting them
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('hands out the recorded append as written even if the producer throws or returns another promise', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { fake, writer } = admissionSetup({ maxPending: 2 });
      const thrown = await writer.admit(() => {
        void writer.appendRaw({ n: 1 });
        throw new Error('log failed');
      });
      const other = await writer.admit(() => {
        void writer.appendRaw({ n: 2 });
        return Promise.reject(new Error('other'));
      });
      const refs = [await thrown.written, await other.written];
      expect(refs.map((r) => (r as StreamEntryRef).id)).toEqual(fake.entries.map((e) => e.id));
      expect(fake.entries).toHaveLength(2); // no duplicate

      const down = admissionSetup({ maxPending: 2, retryDeadlineMs: 500 });
      down.fake.fail(100);
      const failed = await down.writer.admit(() => {
        void down.writer.appendRaw({ n: 3 });
        throw new Error('log failed');
      });
      await down.writer.close();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect((await rejection(failed.written)).code).toBe('unavailable');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('rejects only the admission beyond maxAdmissionWaiters with admission_overflow', async () => {
    const { fake, writer, timers, payloads } = admissionSetup({ maxAdmissionWaiters: 2 });
    fake.block();
    const first = writer.appendRaw({ n: 0 });
    const waiting = [1, 2].map((n) => writer.admit(() => writer.appendRaw({ n })));
    const over = vi.fn(() => writer.appendRaw({ n: 'over' }));
    expect((await rejection(writer.admit(over))).code).toBe('admission_overflow');
    expect(writer.admissionWaiters).toBe(2);

    fake.release();
    await first;
    for (const a of waiting) await (await a).written;
    await (
      await writer.admit(() => writer.appendRaw({ n: 3 }))
    ).written; // not sticky
    expect(over).not.toHaveBeenCalled();
    expect(payloads()).toEqual(['{"n":0}', '{"n":1}', '{"n":2}', '{"n":3}']);
    expect(timers.active()).toBe(0);
  });

  it('fails sticky with admission_timeout when no append completes for the stall bound', async () => {
    const { fake, writer, timers, payloads } = admissionSetup();
    fake.block();
    const first = writer.appendRaw({ n: 0 });
    const produce = vi.fn(() => writer.appendRaw({}));
    const a = writer.admit(produce);
    const b = writer.admit(produce);
    timers.advance(STALL_MS - 1);
    expect(writer.admissionWaiters).toBe(2);
    timers.advance(1);
    expect((await rejection(a)).code).toBe('admission_timeout');
    expect((await rejection(b)).code).toBe('admission_timeout');
    expect(writer.admissionWaiters).toBe(0);
    expect(timers.active()).toBe(0);
    expect((await rejection(writer.admit(produce))).code).toBe('admission_timeout');

    fake.release();
    await first; // accepted before the timeout: still written
    await writer.close();
    expect(produce).not.toHaveBeenCalled();
    expect(payloads()).toEqual(['{"n":0}']);
  });

  it('lets 16 waiters through a slow but moving Redis (6 s per entry, 102 s in total)', async () => {
    const timers = fakeTimers();
    const fake = new FakeStream();
    const slow: StreamClient = {
      xadd: async (key, fields) => {
        await Promise.resolve();
        timers.advance(6000);
        return fake.xadd(key, fields);
      },
    };
    const writer = new EventStreamWriter(slow, scope, {
      maxPending: 1,
      timer: timers.timer,
      clock: timers.now,
    });
    const first = writer.appendRaw({ n: 0 });
    const admitted = Array.from({ length: 16 }, (_, i) =>
      writer.admit(() => writer.appendRaw({ n: i + 1 })),
    );
    await first;
    for (const a of admitted) await (await a).written;
    expect(fake.entries).toHaveLength(17);
    expect(writer.accepting).toBe(true);
    expect(timers.active()).toBe(0);
    expect(timers.steps).toEqual([STALL_MS, 48_000]); // lazily re-armed, not per append
  });

  it('chains the stall timer beyond 2^31-1 ms instead of firing early', async () => {
    const max = 2 ** 31 - 1;
    const { fake, writer, timers } = admissionSetup({ readyTimeoutMs: max, retryDeadlineMs: max });
    fake.block();
    const first = writer.appendRaw({});
    const waiting = writer.admit(() => writer.appendRaw({}));
    timers.advance(max);
    expect(writer.admissionWaiters).toBe(1);
    timers.advance(max + 2000 + 10_000);
    expect((await rejection(waiting)).code).toBe('admission_timeout');
    expect(timers.steps).toEqual([max, max, 12_000]);
    fake.release();
    await first;
  });

  it('settles waiters and keeps a successful XADD successful when cancel() throws', async () => {
    const { fake, writer, timers, payloads } = admissionSetup();
    timers.throwOnCancel();
    fake.block();
    const first = writer.appendRaw({ n: 0 });
    const a = writer.admit(() => writer.appendRaw({ n: 1 }));
    fake.release();
    await first;
    await (
      await a
    ).written;
    expect(payloads()).toEqual(['{"n":0}', '{"n":1}']);
    expect(writer.accepting).toBe(true);

    fake.block();
    const second = writer.appendRaw({ n: 2 });
    const waiting = [
      writer.admit(() => writer.appendRaw({})),
      writer.admit(() => writer.appendRaw({})),
    ];
    const closing = writer.close();
    for (const p of waiting) expect((await rejection(p)).code).toBe('closed');
    fake.release();
    await Promise.all([closing, second]);
  });

  it('marks written as observed: unawaited failed writes raise no unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { fake, writer } = admissionSetup({ maxPending: 2, retryDeadlineMs: 500 });
      fake.fail(100);
      const a = await writer.admit(() => writer.appendRaw({ n: 1 }));
      const b = await writer.admit(() => writer.appendRaw({ n: 2 }));
      await writer.close();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect((await rejection(a.written)).code).toBe('unavailable');
      expect((await rejection(b.written)).code).toBe('unavailable');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('close() rejects waiting admissions with closed and settles accepted writes', async () => {
    const { fake, writer, timers, payloads } = admissionSetup();
    fake.block();
    const first = writer.appendRaw({ n: 0 });
    const produce = vi.fn(() => writer.appendRaw({}));
    const waiting = writer.admit(produce);
    const closing = writer.close();
    expect((await rejection(waiting)).code).toBe('closed');
    expect(timers.active()).toBe(0);
    expect((await rejection(writer.admit(produce))).code).toBe('closed');
    fake.release();
    await Promise.all([closing, first]);
    expect(produce).not.toHaveBeenCalled();
    expect(payloads()).toEqual(['{"n":0}']);
  });

  it('rejects every waiter with the sticky failure when Redis stays down', async () => {
    const { fake, writer, timers } = admissionSetup({ retryDeadlineMs: 500, maxPending: 2 });
    fake.fail(100);
    const queued = [writer.appendRaw({}), writer.appendRaw({})];
    const produce = vi.fn(() => writer.appendRaw({}));
    const waiting = [writer.admit(produce), writer.admit(produce)];
    for (const p of [...queued, ...waiting]) expect((await rejection(p)).code).toBe('unavailable');
    expect(writer.admissionWaiters).toBe(0);
    expect(timers.active()).toBe(0);
    expect(produce).not.toHaveBeenCalled();
    expect((await rejection(writer.admit(produce))).code).toBe('unavailable');
  });

  it('rejects the other waiters once an admitted event is a scope_mismatch', async () => {
    const { fake, writer, timers } = admissionSetup();
    fake.block();
    const first = writer.appendRaw({});
    const foreign = writer.admit(() => writer.appendEvent(event({ tenantId: OTHER_TENANT }), null));
    const after = writer.admit(() => writer.appendRaw({}));
    fake.release();
    await first;
    expect((await rejection((await foreign).written)).code).toBe('scope_mismatch');
    expect((await rejection(after)).code).toBe('scope_mismatch');
    expect(timers.active()).toBe(0);
    expect(fake.entries).toHaveLength(1);
  });

  it('keeps the first sticky failure: scope_mismatch is not masked by a later XADD failure', async () => {
    const { fake, writer } = admissionSetup({ maxPending: 2, retryDeadlineMs: 500 });
    fake.block();
    const queued = writer.appendRaw({});
    const foreign = writer.appendEvent(event({ tenantId: OTHER_TENANT }), null);
    expect((await rejection(foreign)).code).toBe('scope_mismatch');
    fake.fail(100);
    fake.release();
    expect((await rejection(queued)).code).toBe('scope_mismatch');
    expect((await rejection(writer.appendRaw({}))).code).toBe('scope_mismatch');
    expect((await rejection(writer.admit(() => writer.appendRaw({})))).code).toBe('scope_mismatch');
  });

  it('keeps the event and rejection record contracts through admit', async () => {
    const { fake, writer } = admissionSetup();
    fake.block();
    const raw = writer.appendRaw({ text: SECRET });
    const second = writer.admit(() => writer.appendRaw({ n: 2 }));
    fake.release();
    const ref = await raw;
    const ref2 = await (await second).written;
    const ev = await writer.admit(() => writer.appendEvent(event(), ref));
    const rej = writer.admit(() => writer.appendRejection('missing_msg_id', ref2));
    const evRef = await ev.written;
    const rejRef: RejectionRef = await (await rej).written;
    expect(evRef.deadLetter).toBeUndefined();
    expect(rejRef).toEqual({
      id: fake.entries[3]!.id,
      appendId: rejRef.appendId,
      kind: 'rejection',
    });
    const [, , evFields, rejFields] = fake.entries.map((e) => toMap(e.fields));
    expect(evFields).toMatchObject({ kind: 'event', raw_append_id: ref.appendId, raw_id: ref.id });
    expect(rejFields).toMatchObject({
      kind: 'rejection',
      rejection_code: 'missing_msg_id',
      raw_append_id: ref2.appendId,
      raw_id: ref2.id,
    });
    expect(rejFields).not.toHaveProperty('payload');
    expect(fake.entries.map((e) => e.key)).toEqual([
      zaloEventsStreamKey(scope.channelAccountId),
      zaloEventsStreamKey(scope.channelAccountId),
      zaloEventsStreamKey(scope.channelAccountId),
      DEAD_LETTER_STREAM,
    ]);
  });

  it('requires admissionTimeoutMs above one entry worst case', () => {
    const make = (o: StreamWriterOptions) => () =>
      new EventStreamWriter(new FakeStream(), scope, o);
    expect(make({ admissionTimeoutMs: 42_000 })).toThrow(RangeError);
    expect(make({ admissionTimeoutMs: 42_001 })).not.toThrow();
    expect(make({ readyTimeoutMs: 60_000, admissionTimeoutMs: 60_000 })).toThrow(RangeError);
    expect(make({ commandTimeoutMs: 5000, admissionTimeoutMs: 43_000 })).toThrow(RangeError);
    expect(make({ readyTimeoutMs: 60_000 })).not.toThrow(); // the default follows the worst case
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

  it.each([
    'maxPending',
    'maxAdmissionWaiters',
    'admissionTimeoutMs',
    'commandTimeoutMs',
    'retryDeadlineMs',
    'readyTimeoutMs',
    'baseDelayMs',
    'maxDelayMs',
  ] as const)('rejects a non-positive, fractional or too large %s', (name) => {
    const unbounded: string[] = ['maxPending', 'maxAdmissionWaiters', 'admissionTimeoutMs'];
    const tooLarge = unbounded.includes(name) ? 2 ** 53 : 2 ** 31;
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, tooLarge]) {
      expect(() => new EventStreamWriter(new FakeStream(), scope, { [name]: value })).toThrow(
        RangeError,
      );
    }
  });
});

describe('EventStreamWriter delay bounds', () => {
  it('accepts timers up to 2^31-1 and rejects baseDelayMs > maxDelayMs', () => {
    const max = 2 ** 31 - 1;
    const opts = { retryDeadlineMs: max, readyTimeoutMs: max, baseDelayMs: max, maxDelayMs: max };
    expect(() => new EventStreamWriter(new FakeStream(), scope, opts)).not.toThrow();
    expect(
      () => new EventStreamWriter(new FakeStream(), scope, { baseDelayMs: 300, maxDelayMs: 200 }),
    ).toThrow(RangeError);
    expect(() => new EventStreamWriter(new FakeStream(), scope, { baseDelayMs: 5000 })).toThrow(
      RangeError,
    );
  });
});

describe('connectRedis configuration', () => {
  it('swallows an exception thrown by onError (never escapes ioredis emit)', async () => {
    let calls = 0;
    const err = await rejection(
      connectRedis('redis://127.0.0.1:1', {
        readyTimeoutMs: 300,
        onError: () => {
          calls++;
          throw new Error('onError failed');
        },
      }),
    );
    expect(err.code).toBe('unavailable');
    expect(calls).toBeGreaterThan(0);
  });

  it.each(['commandTimeoutMs', 'readyTimeoutMs'] as const)(
    'rejects a non-positive, fractional or too large %s before connecting',
    async (name) => {
      for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31]) {
        await expect(connectRedis('redis://127.0.0.1:1', { [name]: value })).rejects.toThrow(
          RangeError,
        );
      }
    },
  );
});

// Real XADD semantics against the Compose Redis (Valkey); `make test` starts it.
describe('EventStreamWriter against Redis', () => {
  // The tools container gets REDIS_HOST/REDIS_PORT/REDIS_PASSWORD from compose (as the api does),
  // and REDIS_DB: the tests' logical database, never the dev stack's.
  const { REDIS_HOST = 'redis', REDIS_PORT = '6379', REDIS_PASSWORD = '' } = process.env;
  const { REDIS_DB = '0' } = process.env;
  const auth = REDIS_PASSWORD ? `:${encodeURIComponent(REDIS_PASSWORD)}@` : '';
  const url = `redis://${auth}${REDIS_HOST}:${REDIS_PORT}/${REDIS_DB}`;
  let redis: Redis;
  const keys: string[] = [];
  const key = () => {
    const k = `test:zalo:events:${randomUUID()}`;
    keys.push(k);
    return k;
  };

  // Well below the hook timeout, so a missing Redis fails with this message, not a hook timeout.
  beforeAll(async () => {
    try {
      redis = await connectRedis(url, { readyTimeoutMs: 3000 });
    } catch (err) {
      throw new Error('Redis not ready at REDIS_HOST:REDIS_PORT within 3 s; use make test', {
        cause: err,
      });
    }
  }, 10_000);
  afterAll(async () => {
    if (!redis) return;
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  });

  it('connectRedis resolves with a ready client', () => {
    expect(redis.status).toBe('ready');
  });

  it('stores raw then event entries with increasing ids and the expected fields', async () => {
    const k = key();
    const writer = new EventStreamWriter(redisStreamClient(redis), scope, {
      key: k,
      now: () => NOW,
    });
    const raw = await writer.appendRaw({ msgId: '7001', text: 'xin chào' });
    const eventRef = await writer.appendEvent(event(), raw);

    const entries = await redis.xrange(k, '-', '+');
    expect(entries.map(([id]) => id)).toEqual([raw.id, eventRef.id]);
    expect(toMap(entries[0]![1])).toMatchObject({
      kind: 'raw',
      tenant_id: scope.tenantId,
      channel_account_id: scope.channelAccountId,
      payload: '{"msgId":"7001","text":"xin chào"}',
    });
    expect(toMap(entries[0]![1]).append_id).toMatch(UUID_V7);
    expect(toMap(entries[0]![1]).append_id).toBe(raw.appendId);
    expect(toMap(entries[1]![1])).toMatchObject({
      kind: 'event',
      raw_append_id: raw.appendId,
      raw_id: raw.id,
    });
  });

  it('dead-letters poison payloads to their own stream and keeps writing the rest', async () => {
    const k = key();
    const dead = key();
    const writer = new EventStreamWriter(redisStreamClient(redis), scope, {
      key: k,
      deadLetterKey: dead,
    });
    const poison = await writer.appendRaw({ msgId: '7002', at: new Map([['k', 1n]]) });
    const invalid = await writer.appendEvent(event({ type: 'reaction' }), poison);
    const good = await writer.appendRaw({ msgId: '7003' });
    expect([poison, invalid, good].map((r) => r.deadLetter)).toEqual([
      'unserializable',
      'invalid_event',
      undefined,
    ]);
    const deadEntries = (await redis.xrange(dead, '-', '+')).map(([, f]) => toMap(f));
    expect(deadEntries.map((f) => f.error_code)).toEqual(['unserializable', 'invalid_event']);
    for (const f of deadEntries) {
      expect(f).toMatchObject({
        tenant_id: scope.tenantId,
        channel_account_id: scope.channelAccountId,
      });
    }
    expect(JSON.parse(deadEntries[0]!.payload!)).toEqual({
      msgId: '7002',
      at: { $type: 'Map', value: [['k', { $type: 'bigint', value: '1' }]] },
    });
    expect(deadEntries[1]!.raw_append_id).toBe(poison.appendId);
    const main = await redis.xrange(k, '-', '+');
    expect(main.map(([id]) => id)).toEqual([good.id]);
  });

  it('writes nothing of a scope_mismatch event to either stream', async () => {
    const k = key();
    const dead = key();
    const writer = new EventStreamWriter(redisStreamClient(redis), scope, {
      key: k,
      deadLetterKey: dead,
    });
    const raw = await writer.appendRaw({ msgId: '7004' });
    const foreign = event({ tenantId: OTHER_TENANT, text: SECRET });
    await expect(writer.appendEvent(foreign, raw)).rejects.toMatchObject({
      code: 'scope_mismatch',
    });
    await expect(writer.appendRaw({ msgId: '7005' })).rejects.toMatchObject({
      code: 'scope_mismatch',
    });
    expect((await redis.xrange(k, '-', '+')).map(([id]) => id)).toEqual([raw.id]);
    expect(await redis.exists(dead)).toBe(0);
  });

  it('stores a normalization rejection in the dead-letter stream joined to its raw entry', async () => {
    const k = key();
    const dead = key();
    const isolated = { ...scope, tenantId: randomUUID(), channelAccountId: randomUUID() };
    keys.push(zaloPinnedKey(isolated.channelAccountId));
    const writer = new EventStreamWriter(redisStreamClient(redis), isolated, {
      key: k,
      deadLetterKey: dead,
    });
    const raw = await writer.appendRaw({ threadId: '4400001', text: SECRET });
    const rejected = await writer.appendRejection('missing_msg_id', raw);
    const entries = await redis.xrange(dead, '-', '+');
    expect(entries.map(([id]) => id)).toEqual([rejected.id]);
    const fields = toMap(entries[0]![1]);
    expect(fields).toMatchObject({
      kind: 'rejection',
      rejection_code: 'missing_msg_id',
      append_id: rejected.appendId,
      raw_append_id: raw.appendId,
      raw_id: raw.id,
    });
    expect(fields).not.toHaveProperty('payload');
    expect((await redis.xrange(k, '-', '+')).map(([id]) => id)).toEqual([raw.id]);
  });

  it('keeps every entry: no trimming after many appends', async () => {
    const k = key();
    const writer = new EventStreamWriter(redisStreamClient(redis), scope, { key: k });
    await Promise.all(Array.from({ length: 250 }, (_, i) => writer.appendRaw({ i })));
    expect(await redis.xlen(k)).toBe(250);
    const info = (await redis.call('XINFO', 'STREAM', k)) as unknown[];
    expect(info[info.indexOf('max-deleted-entry-id') + 1]).toBe('0-0');
  });

  it('writes an append made before a fresh client is ready (no offline queue)', async () => {
    const k = key();
    const fresh = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 0 });
    fresh.on('error', () => {});
    try {
      expect(fresh.status).not.toBe('ready');
      expect(redisStreamClient(fresh).isReady?.()).toBe(false);
      const writer = new EventStreamWriter(redisStreamClient(fresh), scope, { key: k });
      const { id } = await writer.appendRaw({ early: true });
      expect((await redis.xrange(k, '-', '+')).map(([entryId]) => entryId)).toEqual([id]);
    } finally {
      fresh.disconnect();
    }
  });

  it('times out on an unreachable Redis without printing to the console', async () => {
    const consoleError = vi.spyOn(console, 'error');
    const names: unknown[] = [];
    try {
      const err = await rejection(
        connectRedis(`redis://user:${SECRET}@127.0.0.1:1`, {
          readyTimeoutMs: 400,
          onError: (fields) => names.push(fields),
        }),
      );
      expect(err.code).toBe('unavailable');
      expect(err.message).toBe('Redis not ready in time');
      expect(names.length).toBeGreaterThan(0);
      // errorFields only: type + code, never the message (host, port, credentials).
      for (const fields of names) {
        expect(fields).toEqual({ errorType: 'Error', code: 'ECONNREFUSED', causes: undefined });
      }
      expect(JSON.stringify(names)).not.toContain(SECRET);
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('surfaces a Redis that goes away as unavailable instead of queueing in ioredis', async () => {
    const down = await connectRedis(url, { commandTimeoutMs: 200 });
    try {
      down.disconnect(); // no reconnect: every XADD fails fast
      const writer = new EventStreamWriter(redisStreamClient(down), scope, {
        key: key(),
        readyTimeoutMs: 100,
        retryDeadlineMs: 100,
        baseDelayMs: 10,
      });
      expect((await rejection(writer.appendRaw({}))).code).toBe('unavailable');
    } finally {
      down.disconnect();
    }
  });
});

describe('raw reference format hardening', () => {
  const valid = { id: '1760000000000-0', appendId: '0193a6f0-abcd-7000-8000-000000000001' };
  const invalid = [
    { ...valid, appendId: randomUUID() },
    { ...valid, id: 'not-a-stream-id' },
    { id: 'private message content', appendId: 'private sender name' },
    { ...valid, appendId: '0193a6f0-abcd-6000-8000-000000000001' },
  ];
  it.each(invalid)(
    'dead-letters invalid event references without leaking them: %j',
    async (ref) => {
      const client = new FakeStream();
      const writer = new EventStreamWriter(client, scope);
      const written = await writer.appendEvent(event(), ref);
      await writer.close();
      expect(written.deadLetter).toBe('invalid_event');
      expect(client.entries).toHaveLength(1);
      const entry = client.entries[0]!;
      expect(entry.key).toBe(DEAD_LETTER_STREAM);
      const fields = toMap(entry.fields);
      expect(fields.error_code).toBe('invalid_event');
      expect(fields).not.toHaveProperty('raw_append_id');
      expect(fields).not.toHaveProperty('raw_id');
      expect(fields).not.toHaveProperty('raw_dead_id');
      expect(entry.fields).not.toContain(ref.id);
      expect(entry.fields).not.toContain(ref.appendId);
    },
  );
  it.each(invalid)('rejects invalid rejection references without writing: %j', async (ref) => {
    const client = new FakeStream();
    const writer = new EventStreamWriter(client, scope);
    await expect(writer.appendRejection('missing_msg_id', ref)).rejects.toMatchObject({
      code: 'invalid_rejection',
    });
    await writer.close();
    expect(client.entries).toHaveLength(0);
  });
  it('accepts an uppercase UUID v7 reference from another writer', async () => {
    const client = new FakeStream();
    const writer = new EventStreamWriter(client, scope);
    const ref = { ...valid, appendId: valid.appendId.toUpperCase() };
    expect(await writer.appendEvent(event(), ref)).not.toHaveProperty('deadLetter');
    await expect(writer.appendRejection('missing_msg_id', ref)).resolves.toMatchObject({
      kind: 'rejection',
    });
    await writer.close();
    expect(toMap(client.entries[0]!.fields)).toMatchObject({
      raw_append_id: ref.appendId,
      raw_id: ref.id,
    });
  });
});

describe('corrupt raw parking references', () => {
  it('parks a corrupt raw by validated lookup id without inventing an append id', async () => {
    const { fake, writer } = setup();
    await writer.appendMalformedRawRejection('1760000000000-18446744073709551615');
    await writer.close();
    expect(fake.entries).toHaveLength(1);
    expect(fake.entries[0]!.key).toBe(DEAD_LETTER_STREAM);
    const fields = toMap(fake.entries[0]!.fields);
    expect(fields).toMatchObject({
      kind: 'rejection',
      rejection_code: 'schema_mismatch',
      tenant_id: scope.tenantId,
      channel_account_id: scope.channelAccountId,
      raw_id: '1760000000000-18446744073709551615',
    });
    expect(fields).not.toHaveProperty('raw_append_id');
    expect(fields).not.toHaveProperty('payload');
  });
  it.each(['', 'private message text', '1234567890123456-0', '1-123456789012345678901'])(
    'refuses malformed lookup id %s without writing',
    async (id) => {
      const { fake, writer } = setup();
      await expect(writer.appendMalformedRawRejection(id)).rejects.toMatchObject({
        code: 'invalid_rejection',
      });
      await writer.close();
      expect(fake.entries).toHaveLength(0);
    },
  );
});
