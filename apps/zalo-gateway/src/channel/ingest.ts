// Listener input → durable stream (invariants 4, 5, 7; stream.ts contract items 2–8), called by the
// zca-js adapter (S0-10g8/g9) with the listener's arguments as received; no zca-js import here.
// • Every public call enqueues ONE command into one bounded FIFO, run by one pump; a full queue is
//   a sticky `ingest_overloaded`. An `old_messages` batch is one command issuing items one by one.
//   Inputs are copied (structuredClone) and stamped with their receive time on arrival.
// • Raw first: each item's raw append (`{ listener, payload }`, history adds `threadType`) is
//   durable before its normalizer or correlator runs. Every append goes through
//   `writer.admit` (FIFO, waits instead of `backpressure`); nothing here buffers or retries.
// • Outputs (event / rejection) are issued without awaiting their durability, at most
//   `outputWindow` at a time; the next raw step overlaps them. Held self echoes carry their
//   `{ raw, seq }` context inside the correlator and use no window slot. Customers and recalls
//   never wait for a held echo (owner decision 3(a): the core orders by Zalo `ts` and keeps a
//   recall that arrives before its target).
// • `onComplete(raw, outcome)` fires once per raw entry after ITS terminal append is durable (a
//   dead-lettered raw: the raw append). It is a per-entry ack (XACK, S0-10g7), never a cursor:
//   entries finish out of order. Its throw or rejection goes to `onError`, ingestion goes on.
// • message/undo resolve on their own entry's durability (a held echo keeps its promise pending).
//   history (also empty), drain: a barrier over every entry issued before it; it drains held
//   echoes first (provisional `other_device`, the core upgrades it) and ignores later work.
// • The first durable-write, admission, clock, correlator or overload error is sticky: `onFatal`
//   once, at once; pending calls reject with it, no completion after it. Returned promises are
//   observed (ignoring one never raises unhandledRejection). Nothing here logs. Every wait of the
//   pump ends within the writer's admission and retry deadlines (stream.ts item 8).
import type { InboundMessage } from '@spamkt/shared';
import {
  positiveInt,
  type EventStreamWriter,
  type RejectionRef,
  type StreamEntryRef,
} from '../stream.js';
import {
  DEFAULT_MAX_COMMANDS,
  DEFAULT_OUTPUT_WINDOW,
  IngressError,
  type EntryContext,
  type IngressOutcome,
  type RawEnvelope,
} from './ingest-types.js';
import {
  normalizeMessage,
  normalizeUndo,
  type NormalizeResult,
  type NormalizeScope,
} from './normalize.js';
import type { Correlated } from './origin.js';

export * from './ingest-types.js';

export type IngressWriter = Pick<
  EventStreamWriter,
  'admit' | 'appendRaw' | 'appendEvent' | 'appendRejection'
>;
/** What the ingress calls; an `EchoCorrelator<EntryContext>` is one. */
export interface IngressCorrelator {
  accept(message: InboundMessage, context: EntryContext): Correlated<EntryContext>[];
  drain(): Correlated<EntryContext>[];
}

export interface IngressOptions {
  writer: IngressWriter;
  correlator: IngressCorrelator;
  scope: NormalizeScope; // trusted, from the configuration (never the payload)
  onComplete: (raw: StreamEntryRef, outcome: IngressOutcome) => unknown;
  /** The first sticky error, once; the adapter exits the child (g8). Must not log payloads. */
  onFatal: (err: unknown) => unknown;
  /** What onComplete (or onFatal) threw or rejected with. Must not log payloads. */
  onError?: (err: unknown) => unknown;
  maxCommands?: number;
  outputWindow?: number;
  now?: () => Date; // receive time, read on arrival (enqueue)
  normalizeMessage?: typeof normalizeMessage; // tests inject throwing ones
  normalizeUndo?: typeof normalizeUndo;
}

type Mode = 'message' | 'undo' | 'malformed';
interface Waiter {
  resolve: () => void;
  reject: (err: unknown) => void;
}
/** `next` runs one step; true once the command is done and leaves the queue. */
interface Command extends Waiter {
  next: (self: Waiter) => Promise<boolean>;
}

/** Copied on arrival, so a later mutation by the caller is not stored; uncloneable: as is. */
function snapshot(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return value; // a function, symbol or proxy: the writer dead-letters it anyway
  }
}

/** Observed at once: ignoring the result never raises unhandledRejection; awaiting still rejects. */
function observed<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

export class Ingress {
  private readonly o: Required<IngressOptions>;
  private readonly queue: Command[] = [];
  private failure: { error: unknown } | null = null;
  private pumping = false;
  private seq = 0; // last entry issued
  private through = 0; // every entry ≤ through is terminal (durable-through watermark)
  private readonly ranges: [number, number][] = []; // terminal beyond a gap: sorted, disjoint
  private readonly waiters = new Map<number, Waiter>(); // message/undo calls by seq
  private readonly barriers: (Waiter & { upTo: number })[] = [];
  private outputs = 0; // issued outputs not yet settled
  private wake: (() => void) | null = null; // the pump, waiting for a window slot

  constructor(options: IngressOptions) {
    const o = options; // an explicit `undefined` takes the default too
    this.o = {
      ...o,
      onError: o.onError ?? (() => undefined),
      maxCommands: positiveInt('maxCommands', o.maxCommands ?? DEFAULT_MAX_COMMANDS),
      outputWindow: positiveInt('outputWindow', o.outputWindow ?? DEFAULT_OUTPUT_WINDOW),
      now: o.now ?? (() => new Date()),
      normalizeMessage: o.normalizeMessage ?? normalizeMessage,
      normalizeUndo: o.normalizeUndo ?? normalizeUndo,
    };
  }

  /** Commands waiting in the FIFO (inputs and barriers). */
  get queued(): number {
    return this.queue.length;
  }

  /** Issued raw entries not yet terminal: held echoes, outputs in flight, the pump's current one. */
  get awaiting(): number {
    return this.ranges.reduce((n, [a, b]) => n - (b - a + 1), this.seq - this.through);
  }

  message(payload: unknown): Promise<void> {
    return this.raw({ listener: 'message', payload: snapshot(payload) }, 'message');
  }

  undo(payload: unknown): Promise<void> {
    return this.raw({ listener: 'undo', payload: snapshot(payload) }, 'undo');
  }

  /**
   * An `old_messages` batch, issued item by item, then a barrier. Resolves once every entry issued
   * before its end is terminal. A non-array batch is kept raw and rejected (`schema_mismatch`),
   * then the same barrier runs.
   */
  history(batch: unknown, threadType: unknown): Promise<void> {
    const mode = Array.isArray(batch) ? 'message' : 'malformed';
    const items = Array.isArray(batch) ? batch.map(snapshot) : [snapshot(batch)];
    const type = snapshot(threadType);
    let i = 0;
    return this.enqueue(async (self, at) => {
      if (i >= items.length) return this.barrier(self);
      const payload: unknown = items[i++];
      await this.ingest({ listener: 'old_messages', threadType: type, payload }, mode, at);
      return false;
    });
  }

  /** Before a planned shutdown: a barrier (see history) that releases every held echo. */
  drain(): Promise<void> {
    return this.enqueue((self) => this.barrier(self));
  }

  private raw(envelope: RawEnvelope, mode: Mode): Promise<void> {
    return this.enqueue(async (self, at) => {
      await this.ingest(envelope, mode, at, self);
      return true;
    });
  }

  /**
   * The single entry point: sticky failure and capacity are checked before anything is kept. The
   * arrival time is stamped here (a throwing clock is sticky; catch-up refetches the input).
   */
  private enqueue(next: (self: Waiter, receivedAt: string) => Promise<boolean>): Promise<void> {
    const promise = new Promise<void>((resolve, reject) => {
      if (this.failure) return reject(this.failure.error);
      let at: string;
      try {
        if (this.queue.length >= this.o.maxCommands) throw new IngressError('ingest_overloaded');
        at = this.o.now().toISOString();
      } catch (err) {
        this.fail(err);
        return reject(this.failure!.error);
      }
      this.queue.push({ next: (self) => next(self, at), resolve, reject });
      void this.pump();
    });
    return observed(promise);
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.failure && this.queue.length > 0) {
        const command = this.queue[0]!;
        const done = await command.next(command);
        if (this.failure) break;
        if (done) this.queue.shift();
      }
    } catch (err) {
      this.fail(err);
    } finally {
      this.pumping = false;
    }
  }

  /** Raw first: durable before the receive clock, the normalizer or the correlator. */
  private async ingest(envelope: RawEnvelope, mode: Mode, at: string, self?: Waiter) {
    const { writer, scope } = this.o;
    const raw = await (await this.admit(() => writer.appendRaw(envelope))).written;
    if (this.failure) return;
    const ctx: EntryContext = { raw, seq: ++this.seq };
    if (self) this.waiters.set(ctx.seq, self);
    if (raw.deadLetter) return this.finish(ctx, 'dead_letter'); // never interpreted
    if (mode === 'malformed') return this.rejection(ctx, { ok: false, reason: 'schema_mismatch' });
    if (mode === 'undo') {
      const r = this.normalize(() => this.o.normalizeUndo(scope, envelope.payload, at));
      return r.ok
        ? this.output(ctx, () => writer.appendEvent(r.event, raw))
        : this.rejection(ctx, r);
    }
    const r = this.normalize(() => this.o.normalizeMessage(scope, envelope.payload, at));
    if (!r.ok) return this.rejection(ctx, r);
    await this.emit(this.o.correlator.accept(r.event, ctx));
  }

  /** A throwing normalizer rejects the raw entry, never skips it. */
  private normalize<T>(fn: () => NormalizeResult<T>): NormalizeResult<T> {
    try {
      return fn();
    } catch {
      return { ok: false, reason: 'schema_mismatch' };
    }
  }

  private rejection(ctx: EntryContext, r: Extract<NormalizeResult<unknown>, { ok: false }>) {
    return this.output(ctx, () => this.o.writer.appendRejection(r.reason, ctx.raw));
  }

  private async emit(ready: readonly Correlated<EntryContext>[]): Promise<void> {
    for (const { message, context } of ready) {
      await this.output(context, () => this.o.writer.appendEvent(message, context.raw));
    }
  }

  /** Issues an entry's terminal append once a window slot is free; does not await durability. */
  private async output(
    ctx: EntryContext,
    append: () => Promise<StreamEntryRef | RejectionRef>,
  ): Promise<void> {
    while (this.outputs >= this.o.outputWindow && !this.failure) {
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
    if (this.failure) return;
    const { written } = await this.admit(append);
    this.outputs++;
    void written.then(
      (ref) => {
        this.settled();
        const outcome =
          ref.kind === 'rejection' ? 'rejected' : ref.deadLetter ? 'dead_letter' : 'event';
        this.finish(ctx, outcome);
      },
      (err: unknown) => {
        this.settled();
        this.fail(err);
      },
    );
  }

  /** Never appends after fail(): a refusing producer makes no append (`invalid_admission`). */
  private admit<T>(append: () => Promise<T>) {
    return this.o.writer.admit(() =>
      this.failure ? Promise.reject(this.failure.error) : append(),
    );
  }

  private settled(): void {
    this.outputs--;
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  /** Captures the prefix issued so far, releases earlier held echoes, waits for its durability. */
  private async barrier(self: Waiter): Promise<true> {
    const upTo = this.seq;
    await this.emit(this.o.correlator.drain());
    if (this.through >= upTo) self.resolve();
    else if (!this.failure) this.barriers.push({ ...self, upTo });
    return true;
  }

  private finish(ctx: EntryContext, outcome: IngressOutcome): void {
    if (this.failure) return; // nothing is acknowledged after a failure
    this.call(() => this.o.onComplete(ctx.raw, outcome), true);
    this.waiters.get(ctx.seq)?.resolve();
    this.waiters.delete(ctx.seq);
    this.mark(ctx.seq);
    while (this.barriers[0] && this.barriers[0].upTo <= this.through)
      this.barriers.shift()!.resolve();
  }

  /** Adds a terminal entry to the watermark; entries beyond a gap merge into compact ranges. */
  private mark(seq: number): void {
    const r = this.ranges;
    if (seq === this.through + 1) {
      this.through = seq;
      while (r[0] && r[0][0] === this.through + 1) this.through = r.shift()![1];
      return;
    }
    let i = r.findIndex(([start]) => start > seq);
    if (i < 0) i = r.length;
    const prev = r[i - 1];
    const next = r[i];
    if (prev && prev[1] + 1 === seq) {
      prev[1] = seq;
      if (next && next[0] === seq + 1) prev[1] = r.splice(i, 1)[0]![1];
    } else if (next && next[0] === seq + 1) next[0] = seq;
    else r.splice(i, 0, [seq, seq]);
  }

  /** The one sticky transition: reports once, settles every pending call and barrier. */
  private fail(error: unknown): void {
    if (this.failure) return;
    this.failure = { error };
    const pending = [...this.queue.splice(0), ...this.waiters.values(), ...this.barriers.splice(0)];
    this.waiters.clear();
    for (const w of pending) w.reject(error);
    this.wake?.();
    this.call(() => this.o.onFatal(error), true);
  }

  /** Runs a caller hook; a throw or rejection goes to onError, whose own failure is dropped. */
  private call(hook: () => unknown, report: boolean): void {
    const onError = (err: unknown) => {
      if (report) this.call(() => this.o.onError(err), false);
    };
    try {
      void Promise.resolve(hook()).catch(onError);
    } catch (err) {
      onError(err);
    }
  }
}
