// Synthetic listener fixtures modelled on zca-js 2.2.0 shapes from the spike (REPORT.md items 2, 3,
// 8, 10): invented ids, names and URLs. The real EventStreamWriter runs over an in-memory XADD; no
// Redis, no Zalo.
import { inboundEventSchema } from '@spamkt/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEAD_LETTER_STREAM,
  EVENTS_STREAM,
  EventStreamWriter,
  StreamWriteError,
  type StreamClient,
  type StreamEntryRef,
  type StreamWriterOptions,
} from '../stream.js';
import {
  AUXILIARY_EVENTS,
  Ingress,
  IngressError,
  type AuxiliaryEvent,
  type IngressOutcome,
} from './ingest.js';
import { normalizeMessage, type RawZcaMessage, type RawZcaUndo } from './normalize.js';
import { DEFAULT_HOLD_MS, EchoCorrelator, type PendingSend } from './origin.js';

const scope = {
  tenantId: '0199a000-0000-7000-8000-000000000001',
  channelAccountId: '0199a000-0000-7000-8000-0000000000a1',
  kind: 'zalo_personal' as const,
};
const CUSTOMER = '1000000000000000001';
const OTHER_CUSTOMER = '1000000000000000003';
const SPA = '2000000000000000002';
const SEND_1 = '0199a000-0000-7000-8000-00000000c001';
const CDN = 'https://cdn.example.test/media';
const NOW = new Date('2026-10-22T03:00:00.000Z');

/** In-memory XADD; calls numbered from 0 at or after `failFrom` throw. */
class FakeStream implements StreamClient {
  readonly entries: { key: string; f: Record<string, string> }[] = [];
  failFrom = Infinity;
  /** While set, every XADD waits for it (a slow Redis). */
  gate: Promise<void> | null = null;
  private calls = 0;

  async xadd(key: string, fields: readonly string[]): Promise<string> {
    if (this.gate) await this.gate;
    if (this.calls++ >= this.failFrom) throw new Error('ECONNREFUSED');
    const f: Record<string, string> = {};
    for (let i = 0; i < fields.length; i += 2) f[fields[i]!] = fields[i + 1]!;
    this.entries.push({ key, f });
    return `1760000000000-${this.entries.length - 1}`;
  }

  get kinds(): string[] {
    return this.entries.map((e) => e.f.kind!);
  }
  of(kind: string) {
    return this.entries.filter((e) => e.f.kind === kind).map((e) => e.f);
  }
  payload(i: number): Record<string, unknown> {
    return JSON.parse(this.entries[i]!.f.payload!) as Record<string, unknown>;
  }
}

let fake: FakeStream;
let clock: number;
let correlator: EchoCorrelator;
let completed: { raw: StreamEntryRef; outcome: IngressOutcome }[];
let ingress: Ingress;
let writer: EventStreamWriter;

function build(
  extra: Partial<ConstructorParameters<typeof Ingress>[0]> = {},
  writerOptions: StreamWriterOptions = {},
) {
  writer = new EventStreamWriter(fake, scope, {
    now: () => NOW,
    clock: () => 0,
    retryDeadlineMs: 1, // the first failed XADD is final: no real waiting in tests
    sleep: () => Promise.resolve(),
    ...writerOptions,
  });
  ingress = new Ingress({
    writer,
    correlator,
    scope: { tenantId: scope.tenantId, channelAccountId: scope.channelAccountId, selfUid: SPA },
    onComplete: (raw, outcome) => completed.push({ raw, outcome }),
    now: () => NOW,
    ...extra,
  });
}

beforeEach(() => {
  fake = new FakeStream();
  clock = 1_000_000;
  correlator = new EchoCorrelator({ monotonicNow: () => clock });
  completed = [];
  build();
});

function zmsg(
  data: Partial<RawZcaMessage['data']> = {},
  envelope: Partial<RawZcaMessage> = {},
): RawZcaMessage {
  return {
    type: 0,
    threadId: CUSTOMER,
    isSelf: false,
    ...envelope,
    data: {
      msgId: '7000000000001',
      cliMsgId: '1760000000000',
      uidFrom: CUSTOMER,
      msgType: 'webchat',
      ts: '1760000000000',
      content: 'Xin chào spa',
      ...data,
    },
  };
}
const self = (msgId: string, data: Partial<RawZcaMessage['data']> = {}) =>
  zmsg({ msgId, uidFrom: SPA, cliMsgId: `9${msgId}`, ...data }, { isSelf: true });
const media = (title = '') => ({ title, href: `${CDN}/f1`, thumb: `${CDN}/t1.jpg`, params: '{}' });

const send: PendingSend = {
  channelAccountId: scope.channelAccountId,
  externalMessageId: SEND_1,
  origin: 'staff',
  threadType: 'user',
  threadId: CUSTOMER,
};

/** The normalized entry joined to the raw entry at `rawIndex` by append id. */
function eventFor(rawIndex: number) {
  const raw = fake.entries[rawIndex]!.f;
  const ev = fake.of('event').find((e) => e.raw_append_id === raw.append_id);
  return ev && inboundEventSchema.parse(JSON.parse(ev.payload!));
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (err: unknown) => err,
  );
}

describe('Ingress: raw first, then the normalized event', () => {
  it.each([
    ['webchat', 'Xin chào spa'],
    ['chat.sticker', { id: 1, catId: 2, type: 7 }],
    ['chat.photo', media()],
    ['chat.video.msg', media()],
    ['share.file', media('bang-gia.pdf')],
    ['chat.voice', media()],
    ['chat.unknown.kind', { anything: true }],
  ])('%s: raw envelope, event joined by raw_append_id, released once', async (msgType, content) => {
    const input = zmsg({ msgType, content });
    await ingress.message(input);
    expect(fake.kinds).toEqual(['raw', 'event']);
    expect(fake.entries[0]!.key).toBe(EVENTS_STREAM);
    expect(fake.payload(0)).toEqual({ listener: 'message', payload: input });
    const event = eventFor(0);
    expect(event).toMatchObject({
      type: 'message',
      origin: 'customer',
      receivedAt: NOW.toISOString(),
    });
    expect(completed).toEqual([
      { raw: { id: expect.any(String), appendId: fake.entries[0]!.f.append_id }, outcome: 'event' },
    ]);
  });

  it('the raw entry is durable before the normalizer reads the payload', async () => {
    const seen: string[][] = [];
    build({
      normalizeMessage: (s, raw, at) => {
        seen.push(fake.kinds);
        return normalizeMessage(s, raw, at);
      },
    });
    await ingress.message(zmsg());
    expect(seen).toEqual([['raw']]);
  });

  it('raw appends are issued on arrival, in order, before earlier inputs are processed', async () => {
    await Promise.all([
      ingress.message(zmsg({ msgId: '7000000000001' })),
      ingress.message(zmsg({ msgId: '7000000000002' })),
    ]);
    expect(fake.kinds).toEqual(['raw', 'raw', 'event', 'event']);
    expect(eventFor(1)).toMatchObject({ externalEventId: '7000000000002' });
  });

  it('appends overlap: N inputs keep N raw appends in flight at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const slow = <T>(value: T) => {
      peak = Math.max(peak, ++inFlight);
      return new Promise<T>((resolve) =>
        setTimeout(() => {
          inFlight--;
          resolve(value);
        }, 5),
      );
    };
    let n = 0;
    const ref = () => ({ id: `1-${n}`, appendId: `a${n++}` });
    build({
      writer: {
        accepting: true,
        appendRaw: () => slow(ref()),
        appendEvent: () => slow(ref()),
        appendRejection: () => slow({ ...ref(), kind: 'rejection' as const }),
      },
    });
    const ids = Array.from({ length: 10 }, (_, i) => `70000000000${10 + i}`);
    await Promise.all(ids.map((msgId) => ingress.message(zmsg({ msgId }))));
    expect(peak).toBeGreaterThanOrEqual(10);
    expect(completed).toHaveLength(10);
  });
});

describe('Ingress: writer backpressure is transient', () => {
  it('a history batch larger than maxPending completes', async () => {
    build({}, { maxPending: 2 });
    const items = Array.from({ length: 7 }, (_, i) => zmsg({ msgId: `70000000000${10 + i}` }));
    await ingress.history(items, 0);
    expect(fake.of('event')).toHaveLength(7);
    expect(completed).toHaveLength(7);
  });

  it('a refused append waits with bounded backoff, then retries in place (order kept)', async () => {
    let open = () => {};
    fake.gate = new Promise((resolve) => (open = resolve));
    const sleeps: number[] = [];
    build(
      {
        sleep: (ms) => {
          sleeps.push(ms);
          if (sleeps.length === 3) open(); // the other caller's append drains
          return Promise.resolve();
        },
      },
      { maxPending: 1 },
    );
    const other = writer.appendRaw({ listener: 'reaction', payload: {} }); // fills the writer
    const first = ingress.message(zmsg({ msgId: '7000000000001' }));
    const second = ingress.message(zmsg({ msgId: '7000000000002' }));
    await Promise.all([other, first, second]);
    fake.gate = null;
    expect(sleeps.slice(0, 3)).toEqual([20, 40, 80]);
    expect(fake.kinds).toEqual(['raw', 'raw', 'raw', 'event', 'event']);
    expect(eventFor(2)).toMatchObject({ externalEventId: '7000000000002' });
  });

  const refusing = (code: 'backpressure' | 'unavailable' = 'backpressure') => {
    const refuse = () => Promise.reject(new StreamWriteError(code, 'refused'));
    return {
      accepting: false,
      appendRaw: refuse,
      appendEvent: refuse,
      appendRejection: () => Promise.reject(new StreamWriteError(code, 'refused')),
    };
  };

  it('prolonged backpressure fails with ingest_overloaded within the stall deadline', async () => {
    let ms = 0;
    build({
      writer: refusing(),
      stallTimeoutMs: 5000,
      clock: () => ms,
      sleep: (delay) => {
        ms += delay;
        return Promise.resolve();
      },
    });
    const err = await failure(ingress.message(zmsg()));
    expect(err).toMatchObject({ code: 'ingest_overloaded' });
    expect(ms).toBeGreaterThanOrEqual(5000);
    expect(ms).toBeLessThanOrEqual(5000 + 200); // backoff capped at 200 ms
    expect(await failure(ingress.message(zmsg()))).toBe(err);
    expect(completed).toEqual([]);
  });

  it('the local buffer is bounded by maxQueued', async () => {
    build({ writer: refusing(), maxQueued: 2, sleep: () => new Promise(() => {}) });
    const all = [1, 2, 3].map((i) => failure(ingress.message(zmsg({ msgId: `700000000000${i}` }))));
    const errors = await Promise.all(all);
    expect(errors.every((e) => (e as IngressError).code === 'ingest_overloaded')).toBe(true);
  });

  it('a final refusal (unavailable) is sticky at once, no backoff', async () => {
    const sleeps: number[] = [];
    build({ writer: refusing('unavailable'), sleep: async (ms) => void sleeps.push(ms) });
    expect(await failure(ingress.message(zmsg()))).toMatchObject({ code: 'unavailable' });
    expect(sleeps).toEqual([]);
  });
});

describe('Ingress: rejections keep the raw reference', () => {
  it('normalizer ok:false → rejection entry with its code, no event', async () => {
    await ingress.message(zmsg({ msgId: undefined }));
    expect(fake.kinds).toEqual(['raw', 'rejection']);
    const rej = fake.entries[1]!;
    expect(rej.key).toBe(DEAD_LETTER_STREAM);
    expect(rej.f).toMatchObject({
      rejection_code: 'missing_msg_id',
      raw_append_id: fake.entries[0]!.f.append_id,
    });
    expect(rej.f.payload).toBeUndefined();
    expect(completed.map((c) => c.outcome)).toEqual(['rejected']);
  });

  it('a throwing normalizer is recorded as schema_mismatch, never skipped', async () => {
    build({
      normalizeMessage: () => {
        throw new Error('boom 0909123456');
      },
    });
    await ingress.message(zmsg());
    expect(fake.of('rejection')).toMatchObject([{ rejection_code: 'schema_mismatch' }]);
    expect(completed.map((c) => c.outcome)).toEqual(['rejected']);
  });

  it('undo → recall event; undo without globalMsgId → rejection', async () => {
    const undo: RawZcaUndo = {
      type: 0,
      threadId: CUSTOMER,
      isSelf: false,
      data: {
        msgId: '7000000000009',
        uidFrom: CUSTOMER,
        content: { globalMsgId: '7000000000001' },
      },
    };
    await ingress.undo(undo);
    await ingress.undo({ ...undo, data: { ...undo.data, content: null } });
    expect(fake.payload(0)).toEqual({ listener: 'undo', payload: undo });
    expect(eventFor(0)).toMatchObject({ type: 'recall', recalledMsgId: '7000000000001' });
    expect(fake.of('rejection')).toMatchObject([{ rejection_code: 'missing_recalled_msg_id' }]);
    expect(completed.map((c) => c.outcome)).toEqual(['event', 'rejected']);
  });
});

describe('Ingress: old_messages and auxiliary events', () => {
  it('one raw entry per history item (with the batch threadType); resolves when all durable', async () => {
    const items = [
      zmsg(),
      null,
      zmsg({ msgId: '7000000000002', msgType: 'chat.voice', content: media() }),
    ];
    await ingress.history(items, 0);
    expect(fake.of('raw').map((r) => JSON.parse(r.payload!) as unknown)).toEqual(
      items.map((payload) => ({ listener: 'old_messages', threadType: 0, payload })),
    );
    expect(fake.of('rejection')).toMatchObject([{ rejection_code: 'schema_mismatch' }]);
    expect(completed.map((c) => c.outcome).sort()).toEqual(['event', 'event', 'rejected']);
  });

  it('a batch that is not an array is kept raw and rejected', async () => {
    await ingress.history({ not: 'a list' }, 0);
    expect(fake.kinds).toEqual(['raw', 'rejection']);
  });

  it.each(AUXILIARY_EVENTS)('%s is preserved raw only', async (listener) => {
    await ingress.auxiliary(listener, { msgId: '1', seen: 1 });
    expect(fake.kinds).toEqual(['raw']);
    expect(fake.payload(0)).toEqual({ listener, payload: { msgId: '1', seen: 1 } });
    expect(completed.map((c) => c.outcome)).toEqual(['raw_only']);
  });

  it('an unlisted listener (cipher_key) is refused, nothing written, not sticky', async () => {
    const err = await failure(ingress.auxiliary('cipher_key' as AuxiliaryEvent, { key: 'k' }));
    expect(err).toBeInstanceOf(IngressError);
    expect(fake.entries).toEqual([]);
    await ingress.message(zmsg());
    expect(fake.kinds).toEqual(['raw', 'event']);
  });
});

describe('Ingress: held self echoes', () => {
  it('holds an echo that beats the msgId; customer messages and recalls pass meanwhile', async () => {
    await ingress.sendStarted(send);
    await ingress.message(self('8000000000001'));
    expect(fake.kinds).toEqual(['raw']);
    expect(completed).toEqual([]);
    expect(ingress.awaiting).toBe(1);

    await ingress.message(zmsg({ msgId: '7000000000005' }));
    await ingress.message(zmsg({ msgId: '7000000000006' }, { threadId: OTHER_CUSTOMER }));
    await ingress.undo({
      ...zmsg({ msgId: '7000000000007', content: { globalMsgId: '7000000000005' } }),
    });
    expect(completed.map((c) => c.outcome)).toEqual(['event', 'event', 'event']);

    await ingress.sendCompleted(send, {
      externalEventId: '8000000000001',
      cliMsgId: '98000000000001',
    });
    expect(eventFor(0)).toMatchObject({ origin: 'staff', externalMessageId: SEND_1 });
    expect(completed.at(-1)).toEqual({
      raw: { id: expect.any(String), appendId: fake.entries[0]!.f.append_id },
      outcome: 'event',
    });
    expect(ingress.awaiting).toBe(0);
  });

  it('echo after the msgId is matched at once', async () => {
    await ingress.sendStarted(send);
    await ingress.sendCompleted(send, { externalEventId: '8000000000001' });
    await ingress.message(self('8000000000001'));
    expect(eventFor(0)).toMatchObject({ origin: 'staff' });
  });

  it('sweep after the hold and drain release held messages as other_device', async () => {
    await ingress.sendStarted(send);
    await ingress.message(self('8000000000001'));
    clock += DEFAULT_HOLD_MS;
    await ingress.sweep();
    expect(eventFor(0)).toMatchObject({ origin: 'other_device', externalMessageId: null });

    await ingress.sendStarted({
      ...send,
      externalMessageId: '0199a000-0000-7000-8000-00000000c002',
    });
    await ingress.message(self('8000000000002'));
    expect(ingress.awaiting).toBe(1);
    await ingress.drain();
    expect(completed.map((c) => c.outcome)).toEqual(['event', 'event']);
    expect(ingress.awaiting).toBe(0);
  });

  it('a replayed duplicate gets its own raw reference, in order', async () => {
    await ingress.sendStarted(send);
    await ingress.message(self('8000000000001'));
    await ingress.history([self('8000000000001')], 0);
    await ingress.drain();
    const [first, second] = fake.of('event');
    expect([first!.raw_append_id, second!.raw_append_id]).toEqual([
      fake.entries[0]!.f.append_id,
      fake.entries[1]!.f.append_id,
    ]);
  });

  const recallOf = (msgId: string, target: string): RawZcaUndo => ({
    type: 0,
    threadId: CUSTOMER,
    isSelf: true,
    data: { msgId, uidFrom: SPA, content: { globalMsgId: target } },
  });

  it('a recall of a held echo waits and is appended right after it', async () => {
    await ingress.sendStarted(send);
    await ingress.message(self('8000000000001'));
    await ingress.undo(recallOf('8000000000002', '8000000000001'));
    await ingress.message(zmsg({ msgId: '7000000000005' })); // others still pass
    expect(fake.of('event').map((e) => e.event_type)).toEqual(['message']);
    await ingress.sendCompleted(send, { externalEventId: '8000000000001' });
    const events = fake.of('event').map((e) => JSON.parse(e.payload!) as Record<string, unknown>);
    expect(events.map((e) => [e.type, e.externalEventId])).toEqual([
      ['message', '7000000000005'],
      ['message', '8000000000001'],
      ['recall', '8000000000002'],
    ]);
    expect(fake.of('event')[2]!.raw_append_id).toBe(fake.entries[1]!.f.append_id);
    expect(completed.map((c) => c.outcome)).toEqual(['event', 'event', 'event']);
  });

  it('a recall of an already emitted message, or drain, releases it at once', async () => {
    await ingress.message(self('8000000000001'));
    await ingress.undo(recallOf('8000000000002', '8000000000001'));
    expect(fake.of('event').map((e) => e.event_type)).toEqual(['message', 'recall']);

    await ingress.sendStarted(send);
    await ingress.message(self('8000000000003'));
    await ingress.undo(recallOf('8000000000004', '8000000000003'));
    await ingress.drain();
    expect(fake.of('event').map((e) => e.event_type)).toEqual([
      'message',
      'recall',
      'message',
      'recall',
    ]);
  });

  it('sendStarted is ordered after a self message received before it', async () => {
    let open = () => {};
    fake.gate = new Promise((resolve) => (open = resolve));
    const earlier = ingress.message(self('8000000000001')); // raw XADD still in flight
    const started = ingress.sendStarted(send);
    open();
    await Promise.all([earlier, started]);
    fake.gate = null;
    expect(eventFor(0)).toMatchObject({ origin: 'other_device' });
    expect(ingress.awaiting).toBe(0);
  });
});

describe('Ingress: history probes and caller callbacks', () => {
  it('an empty batch resolves only after earlier inputs are durable', async () => {
    let open = () => {};
    fake.gate = new Promise((resolve) => (open = resolve));
    const order: string[] = [];
    const earlier = ingress.message(zmsg()).then(() => order.push('message'));
    const probe = ingress.history([], 0).then(() => order.push('history'));
    await Promise.resolve();
    expect(order).toEqual([]);
    open();
    await Promise.all([earlier, probe]);
    expect(order).toEqual(['message', 'history']);
  });

  it('an empty batch rejects after a sticky failure', async () => {
    fake.failFrom = 0;
    const err = await failure(ingress.message(zmsg()));
    expect(await failure(ingress.history([], 0))).toBe(err);
  });

  it('a throwing onComplete goes to onError and ingestion continues', async () => {
    const errors: unknown[] = [];
    let calls = 0;
    build({
      onComplete: (raw, outcome) => {
        if (calls++ === 0) throw new Error('xack failed');
        completed.push({ raw, outcome });
      },
      onError: (err) => errors.push(err),
    });
    await ingress.history([zmsg({ msgId: '7000000000001' }), zmsg({ msgId: '7000000000002' })], 0);
    await ingress.message(zmsg({ msgId: '7000000000003' }));
    expect(errors).toHaveLength(1);
    expect(fake.of('event')).toHaveLength(3);
    expect(completed).toHaveLength(2);
  });
});

describe('Ingress: durable-write failure stops and never releases', () => {
  it('raw append fails → rejects; later inputs reject with the same error', async () => {
    fake.failFrom = 0;
    const err = await failure(ingress.message(zmsg()));
    expect(err).toBeInstanceOf(StreamWriteError);
    expect((err as StreamWriteError).code).toBe('unavailable');
    fake.failFrom = Infinity;
    expect(await failure(ingress.message(zmsg()))).toBe(err);
    await expect(ingress.sweep()).resolves.toBeUndefined(); // sweep never rejects
    expect(await failure(ingress.drain())).toBe(err); // drain tells shutdown code
    expect(completed).toEqual([]);
  });

  it('event append fails after a durable raw → no completion', async () => {
    fake.failFrom = 1;
    await failure(ingress.message(zmsg()));
    expect(fake.kinds).toEqual(['raw']);
    expect(completed).toEqual([]);
  });

  it('rejection append fails → no completion', async () => {
    fake.failFrom = 1;
    await failure(ingress.message(zmsg({ msgId: undefined })));
    expect(completed).toEqual([]);
  });

  it('a held echo whose release append fails is never completed', async () => {
    await ingress.sendStarted(send);
    await ingress.message(self('8000000000001'));
    fake.failFrom = 1;
    await ingress.sendCompleted(send, { externalEventId: '8000000000001' }); // never rejects
    expect(completed).toEqual([]);
    expect(await failure(ingress.message(zmsg()))).toBeInstanceOf(StreamWriteError);
  });

  it('a correlator emitting an untracked message is a sticky failure', async () => {
    const stray = normalizeMessage(scope, zmsg(), NOW.toISOString());
    if (!stray.ok) throw new Error('fixture');
    correlator.drain = () => [stray.event];
    const err = await failure(ingress.drain());
    expect(err).toMatchObject({ code: 'untracked_message' });
    expect(fake.entries).toEqual([]);
  });
});

describe('Ingress: round 2 edges', () => {
  it('send notifications never reject, even ignored after a sticky failure', async () => {
    fake.failFrom = 0;
    await failure(ingress.message(zmsg()));
    const ignored = [
      ingress.sendStarted(send),
      ingress.sendCompleted(send, { externalEventId: '8000000000001' }),
      ingress.sendFailed(send),
    ];
    await expect(Promise.all(ignored)).resolves.toEqual([undefined, undefined, undefined]);
  });

  it('a throwing clock is a sticky failure, never a silent drop', async () => {
    const boom = new Error('clock');
    build({
      now: () => {
        throw boom;
      },
    });
    expect(await failure(ingress.message(zmsg()))).toBe(boom);
    expect(await failure(ingress.history([], 0))).toBe(boom);
    expect(fake.entries).toEqual([]);
  });

  it('a recall waits for every held copy of its target: message, message, recall', async () => {
    await ingress.sendStarted(send);
    await ingress.message(self('8000000000001'));
    await ingress.history([self('8000000000001')], 0);
    await ingress.undo({
      type: 0,
      threadId: CUSTOMER,
      isSelf: true,
      data: { msgId: '8000000000002', uidFrom: SPA, content: { globalMsgId: '8000000000001' } },
    });
    expect(ingress.awaiting).toBe(3); // two held copies and the recall
    await ingress.drain();
    expect(fake.of('event').map((e) => e.event_type)).toEqual(['message', 'message', 'recall']);
    expect(ingress.awaiting).toBe(0);
  });

  it('a dead-lettered event is reported as dead_letter, not event', async () => {
    build({
      normalizeMessage: (s, raw, at) => {
        const result = normalizeMessage(s, raw, at);
        if (!result.ok) return result;
        return { ...result, event: { ...result.event, receivedAt: 'not a time' } };
      },
    });
    await ingress.message(zmsg());
    expect(fake.entries.map((e) => e.key)).toEqual([EVENTS_STREAM, DEAD_LETTER_STREAM]);
    expect(completed.map((c) => c.outcome)).toEqual(['dead_letter']);
  });

  it('awaiting counts inputs not yet processed', async () => {
    let open = () => {};
    fake.gate = new Promise((resolve) => (open = resolve));
    const pending = [ingress.message(zmsg()), ingress.auxiliary('reaction', {})];
    expect(ingress.awaiting).toBe(2);
    open();
    await Promise.all(pending);
    fake.gate = null;
    expect(ingress.awaiting).toBe(0);
  });
});

describe('Ingress: round 3 edges', () => {
  it("an input's promise never waits on a later input's raw append", async () => {
    let failB: (err: unknown) => void = () => {};
    let n = 0;
    const ref = () => ({ id: `1-${n}`, appendId: `a${n++}` });
    let raws = 0;
    build({
      writer: {
        accepting: true,
        appendRaw: () =>
          raws++ === 0
            ? Promise.resolve(ref())
            : new Promise<never>((_resolve, reject) => (failB = reject)),
        appendEvent: () => Promise.resolve(ref()),
        appendRejection: () => Promise.resolve({ ...ref(), kind: 'rejection' as const }),
      },
    });
    const a = ingress.message(zmsg({ msgId: '7000000000001' }));
    const b = ingress.message(zmsg({ msgId: '7000000000002' }));
    await expect(a).resolves.toBeUndefined(); // b's raw append is still pending
    const err = new StreamWriteError('unavailable', 'down');
    failB(err);
    expect(await failure(b)).toBe(err);
    expect(await failure(ingress.message(zmsg()))).toBe(err);
    expect(completed.map((c) => c.outcome)).toEqual(['event']);
  });

  it('a dead-lettered raw entry completes as dead_letter with the dead-stream reference', async () => {
    await ingress.message(zmsg({ dName: 1n as unknown as string }));
    await ingress.auxiliary('reaction', { big: 2n });
    expect(fake.entries.map((e) => [e.key, e.f.kind])).toEqual([
      [DEAD_LETTER_STREAM, 'raw'],
      [EVENTS_STREAM, 'event'],
      [DEAD_LETTER_STREAM, 'raw'],
    ]);
    expect(completed.map((c) => [c.outcome, c.raw.deadLetter])).toEqual([
      ['dead_letter', 'unserializable'],
      ['dead_letter', 'unserializable'],
    ]);
  });

  it('a history batch that fits maxQueued waits for room instead of failing', async () => {
    let open = () => {};
    fake.gate = new Promise((resolve) => (open = resolve));
    build({}, { maxPending: 2000 });
    const queued = Array.from({ length: 500 }, (_, i) =>
      ingress.message(zmsg({ msgId: String(7100000000000 + i) })),
    );
    const batch = Array.from({ length: 600 }, (_, i) => zmsg({ msgId: String(7200000000000 + i) }));
    const done = ingress.history(batch, 0);
    expect(ingress.awaiting).toBe(500); // the batch waits outside the backlog
    open();
    await Promise.all([...queued, done]);
    fake.gate = null;
    expect(fake.of('event')).toHaveLength(1100);
  });

  it('only a single batch over maxQueued fails at once', async () => {
    build({ maxQueued: 3 });
    const batch = [1, 2, 3, 4].map((i) => zmsg({ msgId: `700000000000${i}` }));
    expect(await failure(ingress.history(batch, 0))).toMatchObject({ code: 'ingest_overloaded' });
    expect(fake.entries).toEqual([]);
  });

  it('a history batch that cannot get room within the stall deadline fails', async () => {
    let ms = 0;
    fake.gate = new Promise(() => {}); // never drains
    build({
      maxQueued: 3,
      stallTimeoutMs: 1000,
      clock: () => ms,
      sleep: (delay) => ((ms += delay), Promise.resolve()),
    });
    const stuck = [ingress.message(zmsg()), ingress.message(zmsg({ msgId: '7000000000002' }))];
    const batch = [zmsg({ msgId: '7000000000003' }), zmsg({ msgId: '7000000000004' })];
    expect(await failure(ingress.history(batch, 0))).toMatchObject({ code: 'ingest_overloaded' });
    expect(ms).toBeGreaterThanOrEqual(1000);
    void stuck;
  });
});
