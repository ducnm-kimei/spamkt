// Ingress regressions (S0-10g6c core, S0-10g6d notifications, stall guard, auxiliary events). One
// test (or more) per finding class of the closed PR #119 (.cook/S0-10g6r/findings.md) and per
// acceptance check of .cook/S0-10g6r/plan.json. Synthetic fixtures only; no Redis, no Zalo.
import { renderPortalCodeMessage, zaloEventsStreamKey, type InboundMessage } from '@spamkt/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEAD_LETTER_STREAM,
  EventStreamWriter,
  StreamWriteError,
  type StreamClient,
  type StreamEntryRef,
  type StreamScope,
  type StreamWriterOptions,
} from '../stream.js';
import {
  AUXILIARY_EVENTS,
  Ingress,
  IngressError,
  STALL_MARGIN_MS,
  type EntryContext,
  type IngressCorrelator,
  type IngressOptions,
  type IngressOutcome,
} from './ingest.js';
import { normalizeMessage, type RawZcaMessage, type RawZcaUndo } from './normalize.js';
import { DEFAULT_HOLD_MS, EchoCorrelator, type PendingSend } from './origin.js';

const TENANT = '0199a000-0000-7000-8000-000000000001';
const ACCOUNT = '0199a000-0000-7000-8000-0000000000a1';
const OTHER_TENANT = '0199a000-0000-7000-8000-000000000002';
const SEND_1 = '0199a000-0000-7000-8000-00000000c001';
const scope: StreamScope = { tenantId: TENANT, channelAccountId: ACCOUNT, kind: 'zalo_personal' };
const CUSTOMER = '1000000000000000001';
const SPA = '2000000000000000002';
const TS_MS = 1_760_000_000_000;
const SECRET_TEXT = 'Nội dung bí mật của khách';

function raw(
  msgId: string,
  { self = false, threadId = CUSTOMER, text = 'Xin chào spa' } = {},
): RawZcaMessage {
  return {
    type: 0,
    threadId,
    isSelf: self,
    data: {
      msgId,
      cliMsgId: `cli-${msgId}`,
      uidFrom: self ? SPA : CUSTOMER,
      dName: 'Khách Thử Nghiệm',
      msgType: 'webchat',
      ts: String(TS_MS),
      content: text,
    },
  };
}

const undo = (msgId: string, recalled: string, self = true): RawZcaUndo => ({
  type: 0,
  threadId: CUSTOMER,
  isSelf: self,
  data: {
    msgId,
    uidFrom: self ? SPA : CUSTOMER,
    ts: String(TS_MS),
    content: { globalMsgId: recalled },
  },
});

const pending = (threadId = CUSTOMER): PendingSend => ({
  channelAccountId: ACCOUNT,
  externalMessageId: SEND_1,
  origin: 'staff',
  threadType: 'user',
  threadId,
});

/** XADD in memory. `hold()`: every call waits for `step()` (one at a time, in order). */
class FakeRedis implements StreamClient {
  readonly entries: { key: string; fields: Record<string, string>; id: string }[] = [];
  private gated = false;
  private readonly gates: (() => void)[] = [];
  failNext = 0;
  calls = 0;

  hold(): void {
    this.gated = true;
  }
  open(): void {
    this.gated = false;
    for (const g of this.gates.splice(0)) g();
  }
  get waiting(): number {
    return this.gates.length;
  }
  step(): void {
    this.gates.shift()?.();
  }

  async xadd(key: string, fields: readonly string[]): Promise<string> {
    this.calls++;
    if (this.gated) await new Promise<void>((resolve) => this.gates.push(resolve));
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error(`redis down ${SECRET_TEXT}`);
    }
    const map: Record<string, string> = {};
    for (let i = 0; i < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!;
    const id = `${TS_MS}-${this.entries.length}`;
    this.entries.push({ key, fields: map, id });
    return id;
  }

  /** `kind:detail` per entry, in stream order: raw:<listener>, event:<msgId>, rejection:<code>. */
  get log(): string[] {
    return this.entries.map(({ key, fields }) => {
      const dead = key === DEAD_LETTER_STREAM ? '!' : '';
      if (fields.kind === 'raw') {
        const env = JSON.parse(fields.payload ?? 'null') as { listener?: string } | null;
        return `${dead}raw:${env?.listener ?? '?'}`;
      }
      if (fields.kind === 'rejection') return `rejection:${fields.rejection_code}`;
      const payload = JSON.parse(fields.payload ?? '{}') as Record<string, unknown>;
      const id =
        payload.type === 'recall'
          ? `recall:${String(payload.recalledMsgId)}`
          : payload.externalEventId;
      return `${dead}event:${String(id)}`;
    });
  }
}

/** Lets every pending promise and Redis step settle (no real timers involved). */
async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

let unhandled: unknown[] = [];
const onUnhandled = (err: unknown) => unhandled.push(err);
beforeEach(() => {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
});
afterEach(async () => {
  await settle();
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

interface SetupOptions {
  writer?: StreamWriterOptions;
  ingress?: Partial<IngressOptions>;
  correlator?: Partial<IngressCorrelator>;
}

function setup(o: SetupOptions = {}) {
  const redis = new FakeRedis();
  let clock = 0;
  const writer = new EventStreamWriter(redis, scope, {
    now: () => new Date(TS_MS),
    clock: () => clock,
    sleep: () => Promise.reject(new Error('no retry in tests')), // a failed XADD is final at once
    ...o.writer,
  });
  const correlator = new EchoCorrelator<EntryContext>({ monotonicNow: () => clock });
  const completed: { raw: StreamEntryRef; outcome: IngressOutcome }[] = [];
  const fatal: unknown[] = [];
  const errors: unknown[] = [];
  const timers: { fire: () => void; ms: number; cancelled: boolean; fired: boolean }[] = [];
  const stub: IngressCorrelator = {
    accept: () => [],
    drain: () => [],
    begin: () => undefined,
    complete: () => [],
    fail: () => [],
    sweep: () => [],
    ...o.correlator,
  };
  const ingress = new Ingress({
    writer,
    correlator: o.correlator ? stub : correlator,
    clock: () => clock,
    timer: (fire, ms) => {
      const t = {
        ms,
        cancelled: false,
        fired: false,
        fire: () => {
          t.fired = true;
          fire();
        },
      };
      timers.push(t);
      return () => void (t.cancelled = true);
    },
    scope: { tenantId: TENANT, channelAccountId: ACCOUNT, selfUid: SPA },
    onComplete: (r, outcome) => void completed.push({ raw: r, outcome }),
    onFatal: (err) => void fatal.push(err),
    onError: (err) => void errors.push(err),
    now: () => new Date(TS_MS + 250),
    ...o.ingress,
  });
  const outcomes = () => completed.map((c) => c.outcome);
  const advance = (ms: number) => (clock += ms);
  return {
    redis,
    writer,
    correlator,
    ingress,
    completed,
    outcomes,
    fatal,
    errors,
    advance,
    timers,
  };
}

/** Records how a promise settled, without leaving it unobserved. */
function track(p: Promise<unknown>) {
  const state: { status: 'pending' | 'resolved' | 'rejected'; error?: unknown } = {
    status: 'pending',
  };
  p.then(
    () => (state.status = 'resolved'),
    (error: unknown) => Object.assign(state, { status: 'rejected', error }),
  );
  return state;
}

describe('raw first', () => {
  it('runs no normalizer or correlator before the raw append is durable', async () => {
    const now = vi.fn(() => new Date(TS_MS));
    const norm = vi.fn(normalizeMessage);
    const inner = new EchoCorrelator<EntryContext>();
    const accept = vi.fn((m: InboundMessage, c: EntryContext) => inner.accept(m, c));
    const correlator: Partial<IngressCorrelator> = { accept, drain: () => inner.drain() };
    const s = setup({ ingress: { now, normalizeMessage: norm }, correlator });
    s.redis.hold();
    const done = track(s.ingress.message(raw('7001')));
    await settle();
    expect(s.redis.waiting).toBe(1); // the raw XADD is in flight
    expect([now.mock.calls.length, norm.mock.calls.length, accept.mock.calls.length]).toEqual([
      1,
      0,
      0, // only the arrival stamp
    ]);
    s.redis.open();
    await settle();
    expect(done.status).toBe('resolved');
    expect(norm).toHaveBeenCalledOnce();
    expect(accept).toHaveBeenCalledOnce();
    expect(s.redis.log).toEqual(['raw:message', 'event:7001']);
  });

  it('stamps receivedAt on arrival, not after the queue wait', async () => {
    let wall = TS_MS;
    const t = setup({ ingress: { now: () => new Date(wall) } });
    t.redis.hold();
    void t.ingress.message(raw('7001'));
    const h = t.ingress.history([raw('7002'), raw('7003')], 0);
    wall += 60_000; // the inputs wait in the queue and behind slow Redis
    t.redis.open();
    await h;
    const events = t.redis.entries.filter((e) => e.fields.kind === 'event');
    const stamps = events.map((e) => (JSON.parse(e.fields.payload!) as InboundMessage).receivedAt);
    expect(stamps).toEqual(Array(3).fill(new Date(TS_MS).toISOString()));
  });

  it('stores the input as received even if the caller mutates it later', async () => {
    const t = setup();
    t.redis.hold();
    const live = raw('7001');
    const items = [raw('7002')];
    void t.ingress.message(live);
    const h = t.ingress.history(items, 0);
    live.data.content = 'changed';
    items[0]!.data.msgId = '9999';
    items.push(raw('7003'));
    t.redis.open();
    await h;
    expect(t.redis.log).toEqual(['raw:message', 'event:7001', 'raw:old_messages', 'event:7002']);
    const stored = JSON.parse(t.redis.entries[0]!.fields.payload!) as { payload: RawZcaMessage };
    expect(stored.payload.data.content).toBe('Xin chào spa');
  });

  it('keeps the listener envelope and the history threadType in the raw entry', async () => {
    const t = setup();
    await t.ingress.history([raw('7001')], 0);
    const env = JSON.parse(t.redis.entries[0]!.fields.payload!) as Record<string, unknown>;
    expect(env).toMatchObject({ listener: 'old_messages', threadType: 0 });
    expect(env.payload).toMatchObject({ data: { msgId: '7001' } });
  });

  it('a throwing receive clock is sticky, reported at once, nothing acked', async () => {
    const boom = new Error('clock');
    const t = setup({
      ingress: {
        now: () => {
          throw boom;
        },
      },
    });
    await expect(t.ingress.message(raw('7001'))).rejects.toBe(boom);
    expect(t.completed).toEqual([]);
    expect(t.fatal).toEqual([boom]);
    await expect(t.ingress.message(raw('7002'))).rejects.toBe(boom);
    expect(t.redis.log).toEqual([]); // nothing kept: the restarted child's catch-up refetches it
  });

  it('a throwing correlator clock is sticky too; no history item is dropped silently', async () => {
    const boom = new Error('monotonic');
    const s = setup({
      correlator: {
        accept: () => {
          throw boom;
        },
        drain: () => [],
      },
    });
    await expect(s.ingress.history([raw('7001'), raw('7002')], 0)).rejects.toBe(boom);
    expect(s.redis.log).toEqual(['raw:old_messages']); // the second item never ran
    expect(s.fatal).toEqual([boom]);
    expect(s.completed).toEqual([]);
  });
});

describe('outcomes and rejections', () => {
  it('rejects with the exact raw reference when the normalizer says no or throws', async () => {
    const t = setup({
      ingress: {
        normalizeUndo: () => {
          throw new Error(SECRET_TEXT);
        },
      },
    });
    await t.ingress.message({ ...raw('x'), data: { ...raw('x').data, msgId: undefined } });
    await t.ingress.undo(undo('9001', '7001'));
    await t.ingress.history('not an array', 0);
    expect(t.redis.log).toEqual([
      'raw:message',
      'rejection:missing_msg_id',
      'raw:undo',
      'rejection:schema_mismatch',
      'raw:old_messages',
      'rejection:schema_mismatch',
    ]);
    const [r0, j0, r1, j1, r2, j2] = t.redis.entries;
    expect(j0!.fields.raw_append_id).toBe(r0!.fields.append_id);
    expect(j1!.fields.raw_append_id).toBe(r1!.fields.append_id);
    expect(j2!.fields.raw_append_id).toBe(r2!.fields.append_id);
    expect(t.outcomes()).toEqual(['rejected', 'rejected', 'rejected']);
    expect(t.completed.map((c) => c.raw.appendId)).toEqual(
      [r0, r1, r2].map((r) => r!.fields.append_id),
    );
  });

  it('a dead-lettered event completes once as dead_letter', async () => {
    const correlator: Partial<IngressCorrelator> = {
      // A correlator bug producing an invalid event: the writer dead-letters it (contract item 5).
      accept: (message, context) => [
        { message: { ...message, threadType: 'bogus' } as unknown as InboundMessage, context },
      ],
      drain: () => [],
    };
    const s = setup({ correlator });
    await s.ingress.message(raw('7001'));
    expect(s.redis.log).toEqual(['raw:message', '!event:7001']);
    expect(s.outcomes()).toEqual(['dead_letter']);
  });

  it('a dead-lettered raw entry completes once as dead_letter and is never interpreted', async () => {
    const norm = vi.fn(normalizeMessage);
    const t = setup({ ingress: { normalizeMessage: norm } });
    const poison = { ...raw('7001'), extra: 10n }; // bigint: not plain JSON
    await t.ingress.message(poison);
    await t.ingress.undo({ ...undo('9001', '7001'), extra: 10n });
    await t.ingress.history([poison], 0);
    await t.ingress.history({ extra: 10n }, 0);
    expect(t.redis.log).toEqual([
      '!raw:message',
      '!raw:undo',
      '!raw:old_messages',
      '!raw:old_messages',
    ]);
    expect(t.outcomes()).toEqual(['dead_letter', 'dead_letter', 'dead_letter', 'dead_letter']);
    expect(t.completed.every((c) => c.raw.deadLetter === 'unserializable')).toBe(true);
    expect(norm).not.toHaveBeenCalled();
  });
});

describe('writer admission (no ingress buffer, no polling)', () => {
  it('waits for writer capacity instead of failing on backpressure; no duplicate appends', async () => {
    const t = setup({ writer: { maxPending: 1 } });
    t.redis.hold();
    // A competing producer fills the only slot.
    const other = t.writer.appendRaw({ other: true });
    const inputs = [t.ingress.message(raw('7001')), t.ingress.message(raw('7002'))];
    await settle();
    expect(t.writer.admissionWaiters).toBe(1); // the pump's single admission request
    for (let i = 0; i < 5; i++) {
      t.redis.step();
      await settle();
    }
    await Promise.all([other, ...inputs]);
    expect(t.fatal).toEqual([]);
    expect(t.redis.calls).toBe(5);
    expect(t.redis.log).toEqual([
      'raw:?',
      'raw:message',
      'event:7001',
      'raw:message',
      'event:7002',
    ]);
  });

  it('a stalled writer admission ends in the writer deadline and a sticky fatal ingress', async () => {
    const fires: (() => void)[] = [];
    const t = setup({
      writer: {
        maxPending: 1,
        timer: (fire) => {
          fires.push(fire);
          return () => undefined;
        },
      },
    });
    t.redis.hold();
    void t.writer.appendRaw({ other: true }).catch(() => undefined);
    const m = track(t.ingress.message(raw('7001')));
    await settle();
    t.advance(60_000);
    fires.shift()!();
    await settle();
    expect(m.status).toBe('rejected');
    expect((m.error as StreamWriteError).code).toBe('admission_timeout');
    expect(t.fatal).toHaveLength(1);
    t.redis.open();
  });

  it('never appends after a failure, even when a waiting admission is granted later', async () => {
    const t = setup({ writer: { maxPending: 1 }, ingress: { maxCommands: 1 } });
    t.redis.hold();
    const other = t.writer.appendRaw({ other: true }); // fills the only slot
    const m = track(t.ingress.message(raw('7001'))); // its admission waits
    await settle();
    expect(t.writer.admissionWaiters).toBe(1);
    void t.ingress.drain(); // overflow: sticky while the admission still waits
    t.redis.open();
    await other;
    await settle();
    expect(m.status).toBe('rejected');
    expect(t.redis.log).toEqual(['raw:?']); // only the other producer's entry
    expect(t.fatal).toHaveLength(1);
  });

  it('a durable-write failure is sticky: one onFatal, every pending call settles', async () => {
    const t = setup();
    t.redis.hold();
    const a = track(t.ingress.message(raw('7001')));
    const h = track(t.ingress.history([raw('7002')], 0));
    const d = track(t.ingress.drain());
    await settle();
    t.redis.failNext = 1;
    t.redis.step();
    await settle();
    expect([a.status, h.status, d.status]).toEqual(['rejected', 'rejected', 'rejected']);
    expect(a.error).toBe(h.error);
    expect((a.error as StreamWriteError).code).toBe('unavailable');
    expect(t.fatal).toEqual([a.error]);
    expect(String((a.error as Error).message)).not.toContain(SECRET_TEXT);
    expect(t.ingress.queued).toBe(0);
    t.redis.open();
  });
});

describe('bounded command queue', () => {
  it('one queue entry per call, a history batch included; overflow is one sticky fatal', async () => {
    const t = setup({ ingress: { maxCommands: 3 } });
    t.redis.hold();
    const calls = [
      t.ingress.history([raw('1'), raw('2'), raw('3'), raw('4'), raw('5')], 0),
      t.ingress.message(raw('6')),
      t.ingress.drain(),
    ].map(track);
    expect(t.ingress.queued).toBe(3);
    const over = track(t.ingress.message(raw('7')));
    await settle();
    expect(over.status).toBe('rejected');
    expect((over.error as IngressError).code).toBe('ingest_overloaded');
    expect(calls.map((c) => c.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(t.fatal).toEqual([over.error]);
    t.redis.open();
    await settle();
    expect(t.completed).toEqual([]); // nothing acknowledged after the failure
    await expect(t.ingress.history([], 0)).rejects.toBe(over.error);
  });

  it('a batch many times larger than maxPending, the queue and the window completes', async () => {
    const t = setup({ writer: { maxPending: 2 }, ingress: { maxCommands: 2, outputWindow: 2 } });
    const items = Array.from({ length: 60 }, (_, i) => raw(String(8000 + i)));
    await t.ingress.history(items, 0);
    expect(t.redis.entries).toHaveLength(120);
    expect(t.outcomes()).toEqual(Array(60).fill('event'));
    expect(t.fatal).toEqual([]);
    expect(t.ingress.awaiting).toBe(0);
  });

  it('later inputs never overtake an admitted history batch', async () => {
    const t = setup();
    t.redis.hold();
    const h = t.ingress.history([raw('1'), raw('2'), raw('3')], 0);
    const m = t.ingress.message(raw('4'));
    const u = t.ingress.undo(undo('9', '4', false));
    t.redis.open();
    await Promise.all([h, m, u]);
    const order = t.redis.log.filter((e) => e.startsWith('raw'));
    expect(order).toEqual([
      'raw:old_messages',
      'raw:old_messages',
      'raw:old_messages',
      'raw:message',
      'raw:undo',
    ]);
  });

  it('empty history and drain queue normally while the writer is saturated', async () => {
    const t = setup({ writer: { maxPending: 1 } });
    t.redis.hold();
    void t.writer.appendRaw({ other: true });
    const m = track(t.ingress.message(raw('7001')));
    const probe = track(t.ingress.history([], 0));
    const d = track(t.ingress.drain());
    await settle();
    expect([m.status, probe.status, d.status]).toEqual(['pending', 'pending', 'pending']);
    t.redis.open();
    await settle();
    expect([m.status, probe.status, d.status]).toEqual(['resolved', 'resolved', 'resolved']);
    expect(t.fatal).toEqual([]);
  });

  it('ignored calls create no unhandled rejection before or after a failure', async () => {
    const t = setup({ ingress: { maxCommands: 1 } });
    void t.ingress.message(raw('1'));
    void t.ingress.message(raw('2')); // overflow: sticky
    void t.ingress.drain();
    void t.ingress.history([], 0);
    void t.ingress.undo(undo('9', '1'));
    await settle();
    expect(t.fatal).toHaveLength(1);
    // An awaiting caller still sees the failure.
    await expect(t.ingress.drain()).rejects.toBeInstanceOf(IngressError);
  });
});

describe('pipelined outputs', () => {
  it('issues the next raw append before the previous output is durable, within the window', async () => {
    const t = setup({ ingress: { outputWindow: 1 } });
    t.redis.hold();
    const a = track(t.ingress.message(raw('7001')));
    const b = track(t.ingress.message(raw('7002')));
    await settle();
    t.redis.step(); // A raw
    await settle();
    // A's event and B's raw are both queued in the writer before A's event is durable.
    expect(t.writer.pending).toBe(2);
    t.redis.step(); // A event
    await settle();
    expect(a.status).toBe('resolved');
    expect(b.status).toBe('pending');
    t.redis.open();
    await settle();
    expect(b.status).toBe('resolved');
    expect(t.redis.log).toEqual(['raw:message', 'event:7001', 'raw:message', 'event:7002']);
  });

  it('a full output window makes the pump wait for a settled output, event-driven', async () => {
    const t = setup({ ingress: { outputWindow: 1 } });
    t.correlator.begin(pending());
    void t.ingress.message(raw('7001', { self: true }));
    void t.ingress.message(raw('7002', { self: true }));
    await settle();
    t.redis.hold();
    const d = track(t.ingress.drain()); // releases two held echoes: two outputs, window of one
    await settle();
    expect(t.writer.pending).toBe(1); // the second output waits for a window slot
    t.redis.step();
    await settle();
    expect(t.writer.pending).toBe(1); // woken by the settled output, not by a poll
    t.redis.step();
    await settle();
    expect(d.status).toBe('resolved');
    expect(t.redis.log.slice(-2)).toEqual(['event:7001', 'event:7002']);
  });
});

describe('held self echoes (correlator context)', () => {
  it('customers and recalls pass a held echo; the recall is durable before the echo', async () => {
    const t = setup();
    t.correlator.begin(pending());
    const echo = track(t.ingress.message(raw('7001', { self: true })));
    await t.ingress.message(raw('7002')); // a customer: not behind the held echo
    await t.ingress.undo(undo('9001', '7001')); // the recall of the held echo: appended now
    expect(echo.status).toBe('pending');
    expect(t.correlator.heldCount).toBe(1);
    expect(t.redis.log).toEqual([
      'raw:message',
      'raw:message',
      'event:7002',
      'raw:undo',
      'event:recall:7001',
    ]);
    expect(t.ingress.awaiting).toBe(1);
    await t.ingress.drain();
    expect(echo.status).toBe('resolved');
    expect(t.redis.log.at(-1)).toBe('event:7001');
    // Per-entry acks out of order: the held echo's raw entry is acknowledged last.
    expect(t.completed.map((c) => c.raw.id)).toEqual([1, 3, 0].map((i) => t.redis.entries[i]!.id));
  });

  it('duplicate held copies keep distinct raw refs; no recall is woven between them', async () => {
    const t = setup();
    t.correlator.begin(pending());
    void t.ingress.message(raw('7001', { self: true }));
    void t.ingress.message(raw('7001', { self: true })); // live duplicates retain distinct raws
    void t.ingress.history([], 0); // barrier drains both copies
    await t.ingress.undo(undo('9001', '7001'));
    expect(t.correlator.heldCount).toBe(0); // the history barrier drained both
    await t.ingress.drain();
    const raws = t.redis.entries.filter((e) => e.fields.kind === 'raw');
    const events = t.redis.entries.filter((e) => e.fields.kind === 'event');
    expect(events.map((e) => e.fields.raw_append_id)).toEqual([
      raws[0]!.fields.append_id,
      raws[1]!.fields.append_id,
      raws[2]!.fields.append_id,
    ]);
    expect(t.redis.log.slice(-4)).toEqual([
      'event:7001',
      'event:7001',
      'raw:undo',
      'event:recall:7001',
    ]);
  });

  it('carries the context, not an identity lookup: changed identity fields keep their raw ref', async () => {
    const held: { message: InboundMessage; context: EntryContext }[] = [];
    const correlator: Partial<IngressCorrelator> = {
      accept: (message, context) => {
        held.unshift({ message, context }); // reorders
        return [];
      },
      drain: () =>
        held.splice(0).map(({ message, context }) => ({
          message: { ...message, externalEventId: `x${message.externalEventId}` },
          context,
        })),
    };
    const s = setup({ correlator });
    void s.ingress.message(raw('7001', { self: true }));
    void s.ingress.message(raw('7001', { self: true }));
    await s.ingress.drain();
    const [r0, r1, e0, e1] = s.redis.entries;
    expect([e0!.fields.raw_append_id, e1!.fields.raw_append_id]).toEqual([
      r1!.fields.append_id,
      r0!.fields.append_id,
    ]);
    for (const e of s.redis.entries) expect(e.fields.payload ?? '').not.toContain('"seq"');
  });

  it('a customer message carries one context through the correlator, no shadow table', async () => {
    const inner = new EchoCorrelator<EntryContext>();
    const contexts: EntryContext[] = [];
    const correlator: Partial<IngressCorrelator> = {
      accept: (message, context) => {
        contexts.push(context);
        return inner.accept(message, context);
      },
      drain: () => inner.drain(),
    };
    const s = setup({ correlator });
    await s.ingress.message(raw('7001'));
    expect(contexts).toHaveLength(1);
    expect(Object.keys(contexts[0]!).sort()).toEqual(['raw', 'seq']);
    expect(contexts[0]!.raw).toEqual(s.completed[0]!.raw);
    expect(Object.keys(s.ingress).filter((k) => /waiting|recall|track/i.test(k))).toEqual([]);
  });

  it('own-call isolation: A resolves on its own output; B failing later leaves A resolved', async () => {
    const t = setup();
    t.redis.hold();
    const a = track(t.ingress.message(raw('7001')));
    const b = track(t.ingress.message(raw('7002')));
    await settle();
    t.redis.step(); // A raw
    await settle();
    t.redis.step(); // A event (FIFO ahead of B's raw)
    await settle();
    expect(a.status).toBe('resolved');
    t.redis.failNext = 1;
    t.redis.step(); // B raw fails
    await settle();
    expect([a.status, b.status]).toEqual(['resolved', 'rejected']);
    expect(t.outcomes()).toEqual(['event']);
    t.redis.open();
  });

  it('no hook fires before its own terminal append is durable', async () => {
    const t = setup();
    t.redis.hold();
    void t.ingress.message(raw('7001'));
    await settle();
    t.redis.step(); // raw
    await settle();
    expect(t.completed).toEqual([]); // the event is still in flight
    t.redis.step();
    await settle();
    expect(t.outcomes()).toEqual(['event']);
  });
});

describe('durable prefix barriers', () => {
  it('history([]) stays pending while an earlier output is not durable, then resolves', async () => {
    const t = setup();
    t.redis.hold();
    void t.ingress.message(raw('7001'));
    const probe = track(t.ingress.history([], 0));
    await settle();
    t.redis.step(); // raw
    await settle();
    expect(probe.status).toBe('pending'); // the event append is not durable yet
    t.redis.step();
    await settle();
    expect(probe.status).toBe('resolved');
  });

  it('history([]) and drain reject after a sticky failure (no false liveness)', async () => {
    const t = setup({ ingress: { maxCommands: 1 } });
    void t.ingress.message(raw('1'));
    void t.ingress.message(raw('2'));
    await expect(t.ingress.history([], 0)).rejects.toBeInstanceOf(IngressError);
    await expect(t.ingress.drain()).rejects.toBeInstanceOf(IngressError);
  });

  it('a barrier flushes earlier held echoes and ignores later work', async () => {
    const t = setup();
    t.correlator.begin(pending());
    t.redis.hold();
    void t.ingress.message(raw('7001', { self: true }));
    const d = track(t.ingress.drain());
    const later = track(t.ingress.message(raw('7002')));
    await settle();
    t.redis.step(); // echo raw (held)
    await settle();
    t.redis.step(); // the drained echo's event
    await settle();
    expect(d.status).toBe('resolved'); // the later raw append is still not written
    expect(later.status).toBe('pending');
    expect(t.redis.log).toEqual(['raw:message', 'event:7001']);
    const flushed = JSON.parse(t.redis.entries[1]!.fields.payload!) as InboundMessage;
    expect(flushed.origin).toBe('other_device'); // provisional; the core may upgrade it
    t.redis.open();
    await settle();
    expect(later.status).toBe('resolved');
  });

  it('a nonempty history resolves on its own prefix even while a later message stalls', async () => {
    const t = setup();
    t.redis.hold();
    const h = track(t.ingress.history([raw('1'), raw('2')], 0));
    const later = track(t.ingress.message(raw('3')));
    for (let i = 0; i < 4; i++) {
      await settle();
      t.redis.step();
    }
    await settle();
    expect(h.status).toBe('resolved');
    expect(later.status).toBe('pending');
    t.redis.open();
    await settle();
    expect(later.status).toBe('resolved');
  });

  it('a barrier over a held echo stays resolved when a later output fails', async () => {
    const t = setup();
    t.correlator.begin(pending());
    t.redis.hold();
    void t.ingress.message(raw('7001', { self: true })); // held: in the probe's prefix
    const probe = track(t.ingress.history([], 0));
    const later = track(t.ingress.message(raw('7002')));
    await settle();
    t.redis.step(); // echo raw (held)
    await settle();
    expect(probe.status).toBe('pending'); // the drained echo's event is not durable yet
    t.redis.step(); // the drained echo's event
    await settle();
    expect(probe.status).toBe('resolved');
    t.redis.step(); // the later raw
    await settle();
    t.redis.failNext = 1;
    t.redis.step(); // the later event fails: sticky
    await settle();
    expect([probe.status, later.status]).toEqual(['resolved', 'rejected']);
    expect(t.fatal).toHaveLength(1);
  });

  it('a non-array history is a barrier too: rejection first, then held echoes drained', async () => {
    const t = setup();
    t.correlator.begin(pending());
    void t.ingress.message(raw('7001', { self: true }));
    await settle();
    expect(t.correlator.heldCount).toBe(1);
    await t.ingress.history(null, 0);
    expect(t.correlator.heldCount).toBe(0);
    expect(t.redis.log).toEqual([
      'raw:message',
      'raw:old_messages',
      'rejection:schema_mismatch',
      'event:7001',
    ]);
    expect(t.ingress.awaiting).toBe(0);
  });

  it('keeps compact watermark state behind a held echo', async () => {
    const t = setup();
    t.correlator.begin(pending());
    void t.ingress.message(raw('7001', { self: true }));
    for (let i = 0; i < 50; i++) await t.ingress.message(raw(String(8000 + i)));
    const ranges = (t.ingress as unknown as { ranges: unknown[] }).ranges;
    expect(ranges).toHaveLength(1); // one interval, not 50 completion records
    expect(t.ingress.awaiting).toBe(1);
    await t.ingress.drain();
    expect(ranges).toHaveLength(0);
    expect(t.ingress.awaiting).toBe(0);
  });
});

describe('history deduplication', () => {
  it('keeps three raw + three event entries for two identical batches', async () => {
    const t = setup();
    const batch = [raw('1'), raw('2'), raw('3')];
    await t.ingress.history(batch, 0);
    await t.ingress.history(batch, 0);
    expect(t.redis.entries).toHaveLength(6); // 3 raw + 3 event
    await t.ingress.history([], 0);
    expect(t.redis.entries).toHaveLength(6);
  });
});

describe('recalls inside history (S2-20 B8)', () => {
  // requestOldMessages returns a recall as an item with msgType `chat.undo` (same data as the
  // `undo` listener event, observed in the S2-20 acceptance run): a recall, never a message.
  const historyUndo = (msgId: string, recalled: string) => {
    const u = undo(msgId, recalled, false);
    return { ...u, data: { ...u.data, msgType: 'chat.undo' } };
  };

  it('emits a recall, not a message, for a chat.undo history item', async () => {
    const t = setup();
    await t.ingress.history([raw('7001'), historyUndo('9001', '7001')], 0);
    expect(t.redis.log).toEqual([
      'raw:old_messages',
      'event:7001',
      'raw:old_messages',
      'event:recall:7001',
    ]);
  });

  it('does not re-emit the same history recall on the next probe', async () => {
    const t = setup();
    await t.ingress.history([historyUndo('9001', '7001')], 0);
    await t.ingress.history([historyUndo('9001', '7001')], 0);
    expect(t.redis.log).toEqual(['raw:old_messages', 'event:recall:7001']);
  });

  it('does not re-emit a live recall when the next probe returns it as chat.undo', async () => {
    const t = setup();
    await t.ingress.undo(undo('9001', '7001', false));
    await t.ingress.history([historyUndo('9001', '7001')], 0);
    expect(t.redis.log).toEqual(['raw:undo', 'event:recall:7001']);
  });

  it('records one rejection for a malformed chat.undo returned by every probe', async () => {
    const t = setup();
    const bad = historyUndo('9001', '7001');
    bad.data.content = {}; // no globalMsgId
    await t.ingress.history([bad], 0);
    await t.ingress.history([bad], 0);
    expect(t.redis.log).toEqual(['raw:old_messages', 'rejection:missing_recalled_msg_id']);
    expect(t.outcomes()).toEqual(['rejected']);
  });

  it('replays a stored chat.undo entry as a recall', async () => {
    const t = setup();
    const ref = { id: `${TS_MS}-99`, appendId: '0199a000-0000-7000-8000-0000000000f9' };
    await t.ingress.replay(ref, {
      listener: 'old_messages',
      threadType: 0,
      payload: historyUndo('9001', '7001'),
    });
    expect(t.redis.log).toEqual(['event:recall:7001']);
  });
});

describe('durable recent history ids', () => {
  it('does not suppress valid history after a live copy failed normalization', async () => {
    const normalize = vi.fn(normalizeMessage);
    normalize.mockImplementationOnce(() => ({ ok: false, reason: 'schema_mismatch' }));
    const t = setup({ ingress: { normalizeMessage: normalize } });
    await t.ingress.message(raw('42', { text: 'malformed live variant' }));
    expect(t.redis.log).toContain('rejection:schema_mismatch');
    await t.ingress.history([raw('42')], 0);
    expect(t.redis.log).toEqual([
      'raw:message',
      'rejection:schema_mismatch',
      'raw:old_messages',
      'event:42',
    ]);
  });

  it('skips an identical durable rejection but allows a corrected payload with the same msgId', async () => {
    const normalize = vi.fn(normalizeMessage);
    normalize.mockImplementation((scope, payload, at) => {
      const data = (payload as RawZcaMessage).data;
      return data.content === 'bad'
        ? { ok: false, reason: 'schema_mismatch' }
        : normalizeMessage(scope, payload, at);
    });
    const t = setup({ ingress: { normalizeMessage: normalize } });
    const bad = raw('42', { text: 'bad' });
    await t.ingress.history([bad], 0);
    await t.ingress.history([bad], 0);
    expect(t.redis.log).toEqual(['raw:old_messages', 'rejection:schema_mismatch']);
    expect(normalize).toHaveBeenCalledOnce();
    await t.ingress.history([raw('42')], 0);
    expect(t.redis.log).toEqual([
      'raw:old_messages',
      'rejection:schema_mismatch',
      'raw:old_messages',
      'event:42',
    ]);
  });
  it('bounds the rejected LRU and refreshes an identical rejection on a cache hit', async () => {
    const t = setup({
      ingress: {
        recentIds: 2,
        normalizeMessage: () => ({ ok: false, reason: 'schema_mismatch' }),
      },
    });
    for (const id of ['1', '2', '1', '3', '1']) await t.ingress.history([raw(id)], 0);
    expect(t.redis.entries).toHaveLength(6); // 1 refreshed, 2 evicted
    await t.ingress.history([raw('2')], 0);
    expect(t.redis.entries).toHaveLength(8);
  });
  it('does not cache a rejection until its dead letter is durable', async () => {
    const t = setup({
      ingress: { normalizeMessage: () => ({ ok: false, reason: 'schema_mismatch' }) },
    });
    t.redis.hold();
    const batch = t.ingress.history([raw('42')], 0);
    await settle();
    t.redis.step(); // raw becomes durable, dead-letter write is still held
    await settle();
    const rejected = (t.ingress as unknown as { rejected: Set<string> }).rejected;
    expect(rejected.size).toBe(0);
    t.redis.open();
    await batch;
    expect(rejected.size).toBe(1);
  });
  it('does not cache a failed dead-letter append', async () => {
    const t = setup({
      ingress: { normalizeMessage: () => ({ ok: false, reason: 'schema_mismatch' }) },
    });
    t.redis.hold();
    const batch = t.ingress.history([raw('42')], 0);
    await settle();
    t.redis.step();
    await settle();
    t.redis.failNext = 1;
    t.redis.open();
    await expect(batch).rejects.toThrow();
    expect((t.ingress as unknown as { rejected: Set<string> }).rejected.size).toBe(0);
  });
  it('an empty batch writes nothing and live messages suppress history copies', async () => {
    const t = setup();
    await t.ingress.history([], 0);
    expect(t.redis.entries).toHaveLength(0);
    await t.ingress.message(raw('42'));
    await t.ingress.history([raw('42')], 0);
    expect(t.redis.entries).toHaveLength(2);
  });
  it('never deduplicates invalid ids', async () => {
    const t = setup();
    const batch = [raw('invalid'), {}, null, { data: { msgId: -1 } }];
    await t.ingress.history(batch, 0);
    const count = t.redis.entries.length;
    await t.ingress.history(batch, 0);
    expect(t.redis.entries).toHaveLength(count * 2);
  });
  it('evicts the oldest id at the configured cap', async () => {
    const t = setup({ ingress: { recentIds: 2 } });
    await t.ingress.history([raw('1'), raw('2'), raw('3')], 0);
    await t.ingress.history([raw('1')], 0);
    expect(t.redis.entries).toHaveLength(8);
  });
  it('refreshes existing live ids at the end of the cache', async () => {
    const t = setup({ ingress: { recentIds: 2 } });
    await t.ingress.message(raw('1'));
    await t.ingress.message(raw('2'));
    await t.ingress.message(raw('1'));
    await t.ingress.message(raw('3'));
    await t.ingress.history([raw('1')], 0);
    expect(t.redis.entries).toHaveLength(8);
  });
  it('keeps the all-duplicate barrier and later drain releases held echoes', async () => {
    const t = setup();
    await t.ingress.message(raw('1'));
    await t.ingress.sendStarted(pending());
    void t.ingress.message(raw('2', { self: true }));
    await settle();
    t.redis.hold();
    let done = false;
    const batch = t.ingress.history([raw('1')], 0).then(() => {
      done = true;
    });
    await settle();
    expect(done).toBe(false);
    t.redis.open();
    await batch;
    await t.ingress.sendStarted(pending());
    void t.ingress.message(raw('3', { self: true }));
    await settle();
    expect(t.ingress.awaiting).toBe(1);
    await t.ingress.drain();
    expect(t.ingress.awaiting).toBe(0);
  });
  it('does not remember a failed raw append; a healthy restart appends the item', async () => {
    const t = setup();
    t.redis.failNext = 1;
    await expect(t.ingress.history([raw('1')], 0)).rejects.toThrow();
    expect((t.ingress as unknown as { recent: Set<string> }).recent.has('1')).toBe(false);
    const healthy = setup();
    await healthy.ingress.history([raw('1')], 0);
    expect(healthy.redis.entries).toHaveLength(2);
  });
});

describe('callbacks and fatal reporting', () => {
  it('a throwing or rejecting onComplete is called once, reported, and never stops ingestion', async () => {
    const calls: string[] = [];
    let n = 0;
    const t = setup({
      ingress: {
        onComplete: () => {
          calls.push('c');
          if (n++ === 0) throw new Error('xack bug');
          return Promise.reject(new Error('xack async'));
        },
      },
    });
    await t.ingress.message(raw('7001'));
    await t.ingress.message(raw('7002'));
    await settle();
    expect(calls).toEqual(['c', 'c']);
    expect(t.errors.map((e) => (e as Error).message)).toEqual(['xack bug', 'xack async']);
    expect(t.fatal).toEqual([]);
    expect(t.redis.log).toEqual(['raw:message', 'event:7001', 'raw:message', 'event:7002']);
  });

  it('reports a fatal error at once, once, even if onFatal and onError throw or reject', async () => {
    let fatal = 0;
    const t = setup({
      ingress: {
        maxCommands: 1,
        onFatal: () => {
          fatal++;
          throw new Error('reporter');
        },
        onError: () => Promise.reject(new Error('reporter 2')),
      },
    });
    void t.ingress.message(raw('1'));
    void t.ingress.drain(); // a quiet-account barrier overflows: fatal without any later input
    expect(fatal).toBe(1);
    void t.ingress.drain();
    await settle();
    expect(fatal).toBe(1);
  });

  it('a scope mismatch is fatal, nothing foreign is written, diagnostics carry no payload', async () => {
    const t = setup({
      ingress: { scope: { tenantId: OTHER_TENANT, channelAccountId: ACCOUNT, selfUid: SPA } },
    });
    const err = await t.ingress
      .message(raw('7001', { text: SECRET_TEXT }))
      .catch((e: unknown) => e);
    expect((err as StreamWriteError).code).toBe('scope_mismatch');
    expect(t.redis.log).toEqual(['raw:message']);
    expect(t.fatal).toEqual([err]);
    expect(JSON.stringify(t.fatal.map((e) => (e as Error).message))).not.toContain(SECRET_TEXT);
    expect(t.completed).toEqual([]);
  });
});

describe('options', () => {
  it.each([0, -1, 1.5, Number.NaN])('rejects maxCommands / outputWindow = %s', (v) => {
    expect(() => setup({ ingress: { maxCommands: v } })).toThrow(RangeError);
    expect(() => setup({ ingress: { outputWindow: v } })).toThrow(RangeError);
  });

  it('an option passed as undefined takes its default', async () => {
    const t = setup({
      ingress: {
        normalizeMessage: undefined,
        normalizeUndo: undefined,
        now: undefined,
        onError: undefined,
        maxCommands: undefined,
        outputWindow: undefined,
      },
    });
    await t.ingress.message(raw('7001'));
    await t.ingress.undo(undo('9001', '7001', false));
    expect(t.redis.log).toEqual(['raw:message', 'event:7001', 'raw:undo', 'event:recall:7001']);
    expect(t.fatal).toEqual([]);
  });

  it('counts queued commands and issued-but-unfinished entries without overlap', async () => {
    const t = setup();
    t.correlator.begin(pending());
    t.redis.hold();
    void t.ingress.message(raw('7001', { self: true }));
    void t.ingress.message(raw('7002'));
    expect([t.ingress.queued, t.ingress.awaiting]).toEqual([2, 0]);
    t.redis.step(); // echo raw: held
    await settle();
    expect([t.ingress.queued, t.ingress.awaiting]).toEqual([1, 1]);
    t.redis.step(); // customer raw
    await settle();
    expect([t.ingress.queued, t.ingress.awaiting]).toEqual([0, 2]); // held + output in flight
    t.redis.open();
    await settle();
    expect([t.ingress.queued, t.ingress.awaiting]).toEqual([0, 1]);
  });
});

// A valid message writes raw and normalized entries to its own account stream.
it('writes a valid message only to its account stream', async () => {
  const t = setup();
  await t.ingress.message(raw('7001'));
  expect(new Set(t.redis.entries.map((e) => e.key))).toEqual(
    new Set([zaloEventsStreamKey(ACCOUNT)]),
  );
});

// Latency, counted in Redis round trips (deterministic; a wall-clock measurement with a 2 ms XADD
// is recorded in the PR): a live message costs its own two XADDs, plus whatever is ahead in FIFO.
describe('latency envelope (Redis round trips)', () => {
  async function stepsUntil(t: ReturnType<typeof setup>, state: { status: string }) {
    let steps = 0;
    await settle();
    while (state.status === 'pending') {
      t.redis.step();
      steps++;
      await settle(5);
    }
    return steps;
  }

  it('a customer behind a held echo needs only its own two XADDs (no hold-window delay)', async () => {
    const t = setup();
    t.correlator.begin(pending());
    t.redis.hold();
    void t.ingress.message(raw('7001', { self: true })); // held
    await settle();
    t.redis.step();
    await settle();
    const live = track(t.ingress.message(raw('7002')));
    expect(await stepsUntil(t, live)).toBe(2);
    expect(t.correlator.heldCount).toBe(1);
  });

  it('behind a catch-up batch of N items: bounded by 2N + 2 round trips, never more', async () => {
    const t = setup();
    t.redis.hold();
    const n = 50;
    const batch = track(
      t.ingress.history(
        Array.from({ length: n }, (_, i) => raw(String(8000 + i))),
        0,
      ),
    );
    const live = track(t.ingress.message(raw('9001')));
    expect(await stepsUntil(t, live)).toBe(2 * n + 2);
    expect(batch.status).toBe('resolved');
  });
});

describe('send notifications (S0-10g6d)', () => {
  it('an earlier self message with a delayed raw write is accepted before a later begin', async () => {
    const begin = vi.fn();
    const inner = new EchoCorrelator<EntryContext>();
    const t = setup({
      correlator: {
        accept: (m, c) => inner.accept(m, c),
        drain: () => inner.drain(),
        begin: (send) => {
          begin();
          inner.begin(send);
        },
      },
    });
    t.redis.hold();
    void t.ingress.message(raw('7001', { self: true })); // typed on the spa's phone
    const started = track(t.ingress.sendStarted(pending()));
    await settle();
    expect([begin.mock.calls.length, started.status]).toEqual([0, 'pending']); // SDK must wait
    t.redis.step(); // the earlier raw: accepted with no send in flight, so not held
    await settle();
    expect(started.status).toBe('resolved');
    expect(begin).toHaveBeenCalledOnce();
    t.redis.open();
    await settle();
    const ev = JSON.parse(t.redis.entries[1]!.fields.payload!) as InboundMessage;
    expect(ev.origin).toBe('other_device');
    expect(inner.heldCount).toBe(0);
  });

  it('sendCompleted releases the held echo matched as staff; it is appended and acked', async () => {
    const t = setup();
    await t.ingress.sendStarted(pending());
    const echo = track(t.ingress.message(raw('7001', { self: true })));
    await settle();
    expect(t.correlator.heldCount).toBe(1);
    await t.ingress.sendCompleted(pending(), { externalEventId: '7001', cliMsgId: null });
    await settle();
    expect(echo.status).toBe('resolved');
    const ev = JSON.parse(t.redis.entries[1]!.fields.payload!) as InboundMessage;
    expect([ev.origin, ev.externalMessageId]).toEqual(['staff', SEND_1]);
    expect(t.outcomes()).toEqual(['event']);
  });

  it('sendFailed and a timed-out sweep release held echoes as provisional other_device', async () => {
    const t = setup();
    await t.ingress.sendStarted(pending());
    void t.ingress.message(raw('7001', { self: true }));
    await t.ingress.sendFailed(pending());
    await t.ingress.sendStarted(pending('1000000000000000003'));
    void t.ingress.message(raw('7002', { self: true, threadId: '1000000000000000003' }));
    await settle();
    expect(t.correlator.heldCount).toBe(1);
    t.advance(DEFAULT_HOLD_MS);
    await t.ingress.sweep();
    await settle();
    expect(t.correlator.heldCount).toBe(0);
    expect(t.redis.log).toEqual(['raw:message', 'event:7001', 'raw:message', 'event:7002']);
    expect(t.outcomes()).toEqual(['event', 'event']);
  });

  it('copies the send on arrival: a later mutation by the caller is not what begin sees', async () => {
    const seen: string[] = [];
    const t = setup({ correlator: { begin: (send) => void seen.push(send.threadId) } });
    t.redis.hold();
    void t.ingress.message(raw('1'));
    const send = pending();
    const started = t.ingress.sendStarted(send);
    send.threadId = 'mutated';
    t.redis.open();
    await started;
    expect(seen).toEqual([CUSTOMER]);
  });

  it('ignored notifications never raise unhandledRejection; an awaiting caller sees the failure', async () => {
    const t = setup({ ingress: { maxCommands: 1 } });
    void t.ingress.sendStarted(pending());
    void t.ingress.sendCompleted(pending(), { externalEventId: '1' });
    void t.ingress.sendFailed(pending()); // overflow: sticky
    void t.ingress.sweep();
    void t.ingress.drain();
    await settle();
    expect(t.fatal).toHaveLength(1);
    await expect(t.ingress.sendStarted(pending())).rejects.toBeInstanceOf(IngressError);
    await expect(t.ingress.sweep()).rejects.toBeInstanceOf(IngressError);
  });

  it('notifications, sweep and drain queue normally while the writer is saturated', async () => {
    const t = setup({ writer: { maxPending: 1 } });
    t.redis.hold();
    void t.writer.appendRaw({ other: true });
    const calls = [
      t.ingress.message(raw('7001')),
      t.ingress.sendStarted(pending()),
      t.ingress.sweep(),
      t.ingress.sendFailed(pending()),
      t.ingress.drain(),
    ].map(track);
    await settle();
    expect(calls.every((c) => c.status === 'pending')).toBe(true);
    t.redis.open();
    await settle();
    expect(calls.map((c) => c.status)).toEqual(Array(5).fill('resolved'));
    expect(t.fatal).toEqual([]);
  });

  it('a failure from sweep alone is reported at once (quiet account), once', async () => {
    const boom = new Error('correlator');
    const t = setup({
      correlator: {
        sweep: () => {
          throw boom;
        },
      },
    });
    void t.ingress.sweep(); // nobody awaits it, no later input arrives
    await settle();
    expect(t.fatal).toEqual([boom]);
    void t.ingress.sweep();
    await settle();
    expect(t.fatal).toEqual([boom]);
  });

  it('a released echo whose append fails is fatal at once and never acked', async () => {
    const t = setup();
    await t.ingress.sendStarted(pending());
    const echo = track(t.ingress.message(raw('7001', { self: true })));
    await settle();
    t.redis.failNext = 1;
    void t.ingress.sendFailed(pending()); // fire and forget
    await settle();
    expect(t.fatal).toHaveLength(1);
    expect(echo.status).toBe('rejected');
    expect(t.completed).toEqual([]);
  });

  it('a throwing correlator clock in begin is sticky; sendStarted rejects (do not send)', async () => {
    const boom = new Error('monotonic');
    const t = setup({
      correlator: {
        begin: () => {
          throw boom;
        },
      },
    });
    await expect(t.ingress.sendStarted(pending())).rejects.toBe(boom);
    expect(t.fatal).toEqual([boom]);
  });
});

describe('stall guard (S0-10g6d)', () => {
  /** Fires every pending ingress timer, as if its time had come. */
  const tick = (t: ReturnType<typeof setup>) => {
    for (const timer of t.timers.filter((x) => !x.cancelled && !x.fired)) timer.fire();
  };
  const bound = (t: ReturnType<typeof setup>) => t.writer.maxStallMs + STALL_MARGIN_MS;

  it('defaults above the writer bound and rejects a configured value not above it', () => {
    const t = setup();
    expect(bound(t)).toBe(94_000 + STALL_MARGIN_MS);
    const max = t.writer.maxStallMs;
    expect(() => setup({ ingress: { stallTimeoutMs: max } })).toThrow(RangeError);
    expect(() => setup({ ingress: { stallTimeoutMs: max + 1 } })).not.toThrow();
    expect(() => setup({ ingress: { stallTimeoutMs: undefined } })).not.toThrow();
    // A larger writer bound moves the default with it.
    const big = setup({ writer: { readyTimeoutMs: 600_000 } });
    expect(bound(big)).toBeGreaterThan(600_000);
  });

  it('queued commands without progress fail once with ingest_stalled', async () => {
    const t = setup();
    t.redis.hold(); // the raw XADD never completes
    const m = track(t.ingress.message(raw('7001')));
    const s = track(t.ingress.sendStarted(pending()));
    await settle();
    expect(t.timers.map((x) => x.ms)).toEqual([bound(t)]);
    t.advance(400);
    tick(t); // early: re-armed for the rest, no failure
    expect(t.fatal).toEqual([]);
    expect(t.timers[1]!.ms).toBe(bound(t) - 400);
    t.advance(bound(t));
    tick(t);
    await settle();
    expect([m.status, s.status]).toEqual(['rejected', 'rejected']);
    expect((m.error as IngressError).code).toBe('ingest_stalled');
    expect(t.fatal).toEqual([m.error]);
    t.redis.open();
    await settle();
    expect(t.completed).toEqual([]);
  });

  it('1000 echoes released by one drain onto slow but working Redis never trip it', async () => {
    const t = setup();
    t.correlator.begin(pending());
    for (let i = 0; i < 1000; i++) void t.ingress.message(raw(String(10_000 + i), { self: true }));
    await settle(50);
    expect(t.correlator.heldCount).toBe(1000);
    t.redis.hold();
    const d = track(t.ingress.drain()); // one step, 1000 outputs through a 64-slot window
    await settle();
    for (let i = 0; i < 1000 && d.status === 'pending'; i++) {
      t.advance(5_000); // each write far under the bound; the step as a whole far over it
      tick(t);
      t.redis.step();
      await settle(5);
    }
    await settle();
    expect(d.status).toBe('resolved');
    expect(t.fatal).toEqual([]);
    expect(t.outcomes().filter((o) => o === 'event')).toHaveLength(1000);
  });

  it('reports the writer fault first when the writer itself stalls (large writer bound)', async () => {
    const writerTimers: (() => void)[] = [];
    const t = setup({
      writer: {
        maxPending: 1,
        readyTimeoutMs: 600_000,
        timer: (fire) => {
          writerTimers.push(fire);
          return () => undefined;
        },
      },
    });
    t.redis.hold();
    void t.writer.appendRaw({ other: true }).catch(() => undefined);
    const m = track(t.ingress.message(raw('7001')));
    await settle();
    t.advance(t.writer.maxStallMs - 1); // past the writer's admission bound, under ours
    writerTimers.shift()!();
    tick(t);
    await settle();
    expect((m.error as StreamWriteError).code).toBe('admission_timeout');
    expect(t.fatal).toEqual([m.error]);
    t.redis.open();
  });

  it('each completed step restarts the bound; an idle ingress keeps no timer', async () => {
    const t = setup();
    t.redis.hold();
    const h = t.ingress.history([raw('1'), raw('2')], 0);
    await settle();
    t.advance(bound(t) - 100);
    t.redis.step(); // item 1 raw: progress
    await settle();
    t.advance(bound(t) - 100);
    tick(t); // under the bound since the last progress: re-armed
    expect(t.fatal).toEqual([]);
    t.redis.open();
    await h;
    await t.ingress.drain();
    await settle();
    expect(t.timers.every((x) => x.cancelled || x.fired)).toBe(true);
  });

  it('a throwing stall clock or timer is sticky and reported', async () => {
    const boom = new Error('clock');
    const t = setup({
      ingress: {
        clock: () => {
          throw boom;
        },
      },
    });
    await expect(t.ingress.message(raw('1'))).rejects.toBe(boom);
    expect(t.fatal).toEqual([boom]);
    expect(t.redis.log).toEqual([]);
    const u = setup({
      ingress: {
        timer: () => {
          throw boom;
        },
      },
    });
    await expect(u.ingress.sweep()).rejects.toBe(boom);
    expect(u.fatal).toEqual([boom]);
  });

  it('fail() cancels the stall timer', async () => {
    const t = setup({ ingress: { maxCommands: 1 } });
    t.redis.hold();
    void t.ingress.message(raw('1'));
    void t.ingress.message(raw('2')); // overflow
    await settle();
    expect(t.timers[0]!.cancelled).toBe(true);
    t.redis.open();
  });
});

describe('send scope and auxiliary arguments (S0-10g6d fix round 1)', () => {
  it('a send of another account rejects that call (do not send), not sticky', async () => {
    const begin = vi.fn();
    const t = setup({ correlator: { begin } });
    const foreign = { ...pending(), channelAccountId: '0199a000-0000-7000-8000-0000000000b2' };
    for (const call of [
      t.ingress.sendStarted(foreign),
      t.ingress.sendCompleted(foreign, { externalEventId: '1' }),
      t.ingress.sendFailed(foreign),
    ]) {
      const err = await call.catch((e: unknown) => e);
      expect((err as IngressError).code).toBe('scope_mismatch');
    }
    expect(begin).not.toHaveBeenCalled();
    expect(t.fatal).toEqual([]);
    await t.ingress.sendStarted({ ...pending(), channelAccountId: ACCOUNT.toUpperCase() });
    expect(begin).toHaveBeenCalledOnce();
  });

  it('keeps every auxiliary listener argument as received (old_reactions isGroup)', async () => {
    const t = setup();
    const reactions = [{ rMsg: [{ gMsgID: '1' }] }];
    await t.ingress.auxiliary('old_reactions', reactions, true);
    await t.ingress.auxiliary('reaction', { r: 1 });
    const [a, b] = t.redis.entries.map((e) => JSON.parse(e.fields.payload!) as object);
    const receivedAt = expect.any(String) as string; // the arrival stamp, reused by replay
    expect(a).toEqual({ listener: 'old_reactions', payload: reactions, rest: [true], receivedAt });
    expect(b).toEqual({ listener: 'reaction', payload: { r: 1 }, receivedAt });
  });
});

describe('pending barriers count toward maxCommands', () => {
  it('repeated probes behind a stuck output cannot grow memory without bound', async () => {
    const t = setup({ ingress: { maxCommands: 2 } });
    t.redis.hold();
    void t.ingress.message(raw('1'));
    await settle();
    t.redis.step(); // raw; its event stays in flight
    await settle();
    void t.ingress.history([], 0); // each barrier waits for that event
    void t.ingress.history([], 0);
    await settle();
    expect(t.ingress.queued).toBe(0);
    const third = track(t.ingress.history([], 0));
    await settle();
    expect((third.error as IngressError).code).toBe('ingest_overloaded');
    t.redis.open();
  });
});

describe('auxiliary raw-only events (S0-10g6d)', () => {
  it('keeps each listed event raw and completes it raw_only, in order', async () => {
    const t = setup();
    for (const name of AUXILIARY_EVENTS) await t.ingress.auxiliary(name, { name });
    expect(t.redis.log).toEqual(AUXILIARY_EVENTS.map((n) => `raw:${n}`));
    expect(t.outcomes()).toEqual(AUXILIARY_EVENTS.map(() => 'raw_only'));
  });

  it('never accepts key material or ephemeral events; a caller bug is not sticky', async () => {
    const t = setup();
    for (const name of ['cipher_key', 'typing', 'upload_attachment', 'message']) {
      const err = await t.ingress.auxiliary(name as never, {}).catch((e: unknown) => e);
      expect((err as IngressError).code).toBe('unknown_listener');
    }
    expect(t.redis.entries).toEqual([]);
    expect(t.fatal).toEqual([]);
    await t.ingress.auxiliary('reaction', {});
    expect(t.outcomes()).toEqual(['raw_only']);
  });

  it('a dead-lettered auxiliary raw completes as dead_letter', async () => {
    const t = setup();
    await t.ingress.auxiliary('seen_messages', { n: 1n });
    expect(t.redis.log).toEqual(['!raw:seen_messages']);
    expect(t.outcomes()).toEqual(['dead_letter']);
  });
});

describe('send notification shape (S0-10g6d fix round 2)', () => {
  it('an upper-case account id still matches its echo as staff (trusted form)', async () => {
    const t = setup();
    const upper = { ...pending(), channelAccountId: ACCOUNT.toUpperCase() };
    await t.ingress.sendStarted(upper);
    const echo = track(t.ingress.message(raw('7001', { self: true })));
    await settle();
    expect(t.correlator.heldCount).toBe(1);
    await t.ingress.sendCompleted(upper, { externalEventId: '7001', cliMsgId: null });
    await settle();
    expect(echo.status).toBe('resolved');
    const ev = JSON.parse(t.redis.entries[1]!.fields.payload!) as InboundMessage;
    expect([ev.origin, ev.externalMessageId]).toEqual(['staff', SEND_1]);
  });

  it('a malformed send rejects that call only (do not send) and never reaches the correlator', async () => {
    const calls = vi.fn();
    const t = setup({ correlator: { begin: calls, complete: calls, fail: calls } });
    const bad: [string, Promise<void>][] = [
      ['no externalMessageId', t.ingress.sendStarted({ ...pending(), externalMessageId: '' })],
      ['bad thread type', t.ingress.sendStarted({ ...pending(), threadType: 'x' as never })],
      ['not an object', t.ingress.sendStarted(null as never)],
      ['no result ids', t.ingress.sendCompleted(pending(), null as never)],
      [
        'ids of the wrong type',
        t.ingress.sendCompleted(pending(), { externalEventId: 7 as never }),
      ],
      ['failed without id', t.ingress.sendFailed({ channelAccountId: ACCOUNT } as never)],
    ];
    for (const [, call] of bad) {
      const err = await call.catch((e: unknown) => e);
      expect((err as IngressError).code).toBe('invalid_send');
    }
    expect(calls).not.toHaveBeenCalled();
    expect(t.fatal).toEqual([]);
    expect(t.ingress.queued).toBe(0);
    await t.ingress.sendFailed(pending()); // the ingress still works
    expect(calls).toHaveBeenCalledOnce();
  });
});

// S3-15a (US-PUSH-03, brainstorm §3.1, invariants 4 and 5): the gateway, never the core, decides
// live vs history from the listener that delivered the raw item; dedupe, acks and order unchanged.
describe('delivery flag', () => {
  const deliveries = (t: ReturnType<typeof setup>) =>
    t.redis.entries
      .filter((e) => e.fields.kind === 'event')
      .map((e) => {
        const p = JSON.parse(e.fields.payload ?? '{}') as Record<string, unknown>;
        return `${String(p.externalEventId)}:${String(p.delivery)}`;
      });

  it('a live message event is live; the same item in an old_messages batch is history', async () => {
    const t = setup();
    await t.ingress.message(raw('7001'));
    await t.ingress.history([raw('7002')], 0);
    expect(deliveries(t)).toEqual(['7001:live', '7002:history']);
    // The batch copy of an already-ingested live item stays suppressed (unchanged dedupe).
    await t.ingress.history([raw('7001')], 0);
    expect(t.redis.log).toEqual(['raw:message', 'event:7001', 'raw:old_messages', 'event:7002']);
  });

  it('replay keeps the stored listener: message → live, old_messages → history', async () => {
    const t = setup();
    const ref = (n: number) => ({
      id: `${TS_MS}-${90 + n}`,
      appendId: `0199a000-0000-7000-8000-0000000000e${n}`,
    });
    await t.ingress.replay(ref(1), { listener: 'message', payload: raw('7101') });
    await t.ingress.replay(ref(2), {
      listener: 'old_messages',
      threadType: 0,
      payload: raw('7102'),
    });
    expect(deliveries(t)).toEqual(['7101:live', '7102:history']);
    expect(t.outcomes()).toEqual(['event', 'event']);
  });

  it('a self echo held by the correlator is still written, with its delivery', async () => {
    const t = setup();
    t.correlator.begin(pending());
    void t.ingress.message(raw('7201', { self: true }));
    await t.ingress.drain();
    expect(t.redis.log).toEqual(['raw:message', 'event:7201']);
    expect(deliveries(t)).toEqual(['7201:live']);
    const event = JSON.parse(t.redis.entries[1]!.fields.payload!) as Record<string, unknown>;
    expect(event).toMatchObject({ direction: 'outbound', delivery: 'live' });
  });
});

// Sticker image enrichment (ported from workshopman-crm S14-14): raw first, async lookup off the
// pump, then the enriched event; a failed lookup still appends the original event.
describe('async message enrichment', () => {
  const stickerRaw = (msgId: string): RawZcaMessage => ({
    ...raw(msgId),
    data: {
      ...raw(msgId).data,
      msgType: 'chat.sticker',
      content: { id: 21458, catId: 10302, type: 7 },
    },
  });
  const payloadOf = (t: ReturnType<typeof setup>, msgId: string) =>
    t.redis.entries
      .filter((e) => e.fields.kind === 'event')
      .map((e) => JSON.parse(e.fields.payload ?? '{}') as InboundMessage)
      .find((e) => e.externalEventId === msgId)!;

  it('keeps the raw untouched, does not block later messages, and barriers wait for it', async () => {
    const gate = Promise.withResolvers<void>();
    const seen: string[] = [];
    const t = setup({
      ingress: {
        enrichMessage: (message) => {
          if (message.msgType !== 'chat.sticker') return undefined;
          seen.push(message.externalEventId);
          return gate.promise.then(() => ({
            ...message,
            attachment: { ...message.attachment!, href: 'https://zalo-api.zadn.vn/s.png' },
          }));
        },
      },
    });
    const sticker = track(t.ingress.message(stickerRaw('8001')));
    await settle();
    expect(t.redis.log).toEqual(['raw:message']); // raw durable before the lookup starts
    expect(seen).toEqual(['8001']);
    const text = track(t.ingress.message(raw('8002')));
    await settle();
    expect(t.redis.log).toEqual(['raw:message', 'raw:message', 'event:8002']);
    expect(text.status).toBe('resolved');
    const drain = track(t.ingress.drain());
    await settle();
    expect(drain.status).toBe('pending'); // the barrier covers the enriched event
    gate.resolve();
    await settle();
    expect(t.redis.log).toEqual(['raw:message', 'raw:message', 'event:8002', 'event:8001']);
    expect(sticker.status).toBe('resolved');
    expect(drain.status).toBe('resolved');
    expect(payloadOf(t, '8001').attachment).toEqual({
      href: 'https://zalo-api.zadn.vn/s.png',
      thumb: null,
      description: null,
      params: '{"id":21458,"catId":10302,"type":7}',
    });
    const storedRaw = t.redis.entries[0]!.fields.payload!;
    expect(storedRaw).not.toContain('zadn.vn');
  });

  it('appends the original event when the enrichment rejects', async () => {
    const t = setup({
      ingress: {
        enrichMessage: (message) =>
          message.msgType === 'chat.sticker'
            ? Promise.reject(new Error('lookup failed'))
            : undefined,
      },
    });
    await t.ingress.message(stickerRaw('8101'));
    expect(t.redis.log).toEqual(['raw:message', 'event:8101']);
    expect(t.outcomes()).toEqual(['event']);
    expect(payloadOf(t, '8101').attachment).toEqual({
      href: null,
      thumb: null,
      description: null,
      params: '{"id":21458,"catId":10302,"type":7}',
    });
    expect(t.fatal).toEqual([]);
  });

  it('counts deferred enrichments against the command capacity', async () => {
    const gate = Promise.withResolvers<void>();
    const t = setup({
      ingress: {
        outputWindow: 1,
        maxCommands: 1,
        enrichMessage: (message) =>
          message.msgType === 'chat.sticker' ? gate.promise.then(() => message) : undefined,
      },
    });
    const first = track(t.ingress.message(stickerRaw('8301')));
    await settle();
    expect(t.redis.log).toEqual(['raw:message']);
    const second = track(t.ingress.message(stickerRaw('8302')));
    await settle();
    expect(t.redis.log).toEqual(['raw:message', 'raw:message']);
    const over = track(t.ingress.message(stickerRaw('8303')));
    await settle();
    expect(over.status).toBe('rejected');
    expect((over.error as IngressError).code).toBe('ingest_overloaded');
    expect([first.status, second.status]).toEqual(['rejected', 'rejected']);
    gate.resolve();
    await settle();
    expect(t.redis.log).toEqual(['raw:message', 'raw:message']);
  });

  it('wakes every waiter when several enriched outputs share a full window', async () => {
    const gates = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    let next = 0;
    const t = setup({
      ingress: {
        outputWindow: 1,
        enrichMessage: (message) =>
          message.msgType === 'chat.sticker'
            ? gates[next++]!.promise.then(() => message)
            : undefined,
      },
    });
    const ids = ['8201', '8202', '8203'];
    const running = ids.map((id) => track(t.ingress.message(stickerRaw(id))));
    await settle();
    expect(t.redis.log).toEqual(['raw:message', 'raw:message', 'raw:message']);
    for (const gate of gates) {
      gate.resolve();
      await settle(50);
    }
    await vi.waitFor(() => expect(running.every((r) => r.status === 'resolved')).toBe(true));
    expect(t.redis.log.filter((line) => line.startsWith('event:')).sort()).toEqual(
      ids.map((id) => `event:${id}`).sort(),
    );
    expect(t.fatal).toEqual([]);
  });
});

describe('portal verification code redaction (S11-04a)', () => {
  const TPL = renderPortalCodeMessage('123456');
  const everything = (t: ReturnType<typeof setup>) => JSON.stringify(t.redis.entries);
  const rawPayload = (t: ReturnType<typeof setup>, index = 0) =>
    JSON.parse(t.redis.entries[index]!.fields.payload!) as { payload: RawZcaMessage };

  it('masks a self echo in the raw entry and in the event text', async () => {
    const t = setup();
    await t.ingress.message(raw('7001', { self: true, text: TPL }));
    expect(everything(t)).not.toContain('123456');
    expect(rawPayload(t).payload.data.content).toBe(TPL.replace('123456', '******'));
    const event = JSON.parse(t.redis.entries[1]!.fields.payload!) as InboundMessage;
    expect(JSON.stringify(event)).toContain('******');
  });

  it.each([
    ['echo before the result', true],
    ['echo after the result', false],
  ])('keeps the staff origin and no code with the %s', async (_name, echoFirst) => {
    const t = setup();
    await t.ingress.sendStarted(pending());
    if (echoFirst) {
      const echo = t.ingress.message(raw('7001', { self: true, text: TPL }));
      await settle();
      await t.ingress.sendCompleted(pending(), { externalEventId: '7001', cliMsgId: null });
      await echo;
    } else {
      await t.ingress.sendCompleted(pending(), { externalEventId: '7001', cliMsgId: null });
      await t.ingress.message(raw('7001', { self: true, text: TPL }));
    }
    await settle();
    const events = t.redis.entries
      .filter((e) => e.fields.kind === 'event')
      .map((e) => JSON.parse(e.fields.payload!) as InboundMessage);
    expect(events.map((e) => e.origin)).toEqual(['staff']);
    expect(everything(t)).not.toContain('123456');
  });

  it('masks history items one by one', async () => {
    const t = setup();
    await t.ingress.history([raw('7002', { text: TPL }), raw('7003')], 0);
    const raws = t.redis.entries.filter((e) => e.fields.kind === 'raw');
    expect(raws[0]!.fields.payload).not.toContain('123456');
    expect(raws[0]!.fields.payload).toContain('******');
    expect(raws[1]!.fields.payload).toContain('Xin chào spa');
  });

  it('masks a quote, NFD text, a trailing newline, auxiliary events and undo payloads', async () => {
    const t = setup();
    const quoted = raw('7004');
    (quoted.data as Record<string, unknown>).quote = { msg: TPL };
    await t.ingress.message(quoted);
    await t.ingress.message(raw('7005', { text: TPL.normalize('NFD') }));
    await t.ingress.message(raw('7006', { text: `${TPL}\n` }));
    await t.ingress.auxiliary('old_reactions', { t: TPL }, true);
    await t.ingress.undo(undo('9001', '7001', true));
    const withCode = undo('9002', '7001', true);
    (withCode.data as Record<string, unknown>).content = { globalMsgId: '7001', note: TPL };
    await t.ingress.undo(withCode);
    expect(everything(t)).not.toContain('123456');
    expect(t.redis.entries.filter((e) => e.fields.kind === 'raw')).toHaveLength(6);
  });

  it('dead-letters an uncloneable input with the code already masked', async () => {
    const t = setup();
    await t.ingress.message({ content: TPL, fn: () => 1 });
    const dead = t.redis.entries.filter((e) => e.key === DEAD_LETTER_STREAM);
    expect(dead.length).toBeGreaterThan(0);
    expect(JSON.stringify(dead)).not.toContain('123456');
    expect(t.redis.entries.every((e) => e.key === DEAD_LETTER_STREAM)).toBe(true);
  });

  it('stores text without the anchor and long message ids unchanged', async () => {
    const t = setup();
    await t.ingress.message(raw('7123456789012345678', { text: 'Mã của tôi là 123456' }));
    const stored = rawPayload(t).payload.data as { content: string; msgId: string };
    expect(stored.content).toBe('Mã của tôi là 123456');
    expect(stored.msgId).toBe('7123456789012345678');
  });
});
