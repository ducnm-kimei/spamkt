// Listener input → durable stream (invariants 4, 5; stream.ts contract items 2–4, 7), called by the
// zca-js adapter (S0-10g8/g9) with the listener's arguments as received; no zca-js import here.
// • Appends (raw, event, rejection) are issued in call order without awaiting earlier ones (the
//   writer keeps order). A raw append is issued on arrival as `{ listener, payload }` (`old_messages`:
//   one per item, plus the batch `threadType`), so raw-only auxiliary entries are recognizable.
// • Processing (normalize, correlate, send notifications, sweep, drain) runs one step at a time in
//   call order; an input's step starts only once ITS raw append resolved (raw first).
// An input's promise settles on its own raw append, its own step and the appends that step issued
// (plus earlier steps), never on later inputs.
// `ok: false` or a throwing normalizer → `appendRejection` with the raw reference (never an invalid
// event). A held self message keeps its raw reference until the correlator emits it, without
// blocking other inputs; a recall of it is appended only after every held copy of it.
// `onComplete(raw, outcome)` fires once per raw entry, after its own event/rejection append (raw-only:
// the raw append). It is a PER-ENTRY acknowledgement (XACK, S0-10g7), never a cursor: entries
// complete out of order. A dead-lettered raw entry (`raw.deadLetter`, `raw.id` in the dead stream)
// always completes as `dead_letter`. If `onComplete` throws, `onError` gets it and ingestion goes on.
// Writer `backpressure` is transient: refused appends wait in a bounded buffer, retried in order with
// backoff. A backlog over `maxQueued` or a stall over `stallTimeoutMs` → `ingest_overloaded`. That,
// any other durable-write failure or a throwing clock is sticky: inputs reject, nothing completes
// after it, the child exits and catch-up refetches what was not completed. Nothing here logs.
import type { InboundMessage, InboundRecall } from '@spamkt/shared';
import type { EventStreamWriter, StreamEntryRef } from '../stream.js';
import {
  ADMIT_POLL_MS,
  BACKPRESSURE_BASE_MS,
  BACKPRESSURE_MAX_MS,
  DEFAULT_MAX_QUEUED,
  DEFAULT_STALL_TIMEOUT_MS,
  IngressError,
  isAuxiliary,
  isBackpressure,
  overloaded,
  trackKey,
  type AuxiliaryEvent,
  type IngressOutcome,
  type RawEnvelope,
} from './ingest-types.js';
import {
  normalizeMessage,
  normalizeUndo,
  type NormalizeRejection,
  type NormalizeResult,
  type NormalizeScope,
} from './normalize.js';
import type { EchoCorrelator, PendingSend, SentIds } from './origin.js';

export * from './ingest-types.js';

export type IngressWriter = Pick<
  EventStreamWriter,
  'appendRaw' | 'appendEvent' | 'appendRejection' | 'accepting'
>;
export type IngressCorrelator = Pick<
  EchoCorrelator,
  'begin' | 'complete' | 'fail' | 'sweep' | 'drain' | 'accept' | 'heldCount'
>;

export interface IngressOptions {
  writer: IngressWriter;
  correlator: IngressCorrelator;
  /** Trusted scope from the configuration (never the payload). */
  scope: NormalizeScope;
  onComplete: (raw: StreamEntryRef, outcome: IngressOutcome) => void;
  /** Gets what `onComplete` threw (a caller bug); must not log payload content. */
  onError?: (err: unknown) => void;
  /** Cap on buffered appends and on unprocessed inputs; past it: `ingest_overloaded`. */
  maxQueued?: number;
  /** Longest writer stall (or history admission wait) before `ingest_overloaded`. */
  stallTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number; // monotonic ms for the stall deadline
  now?: () => Date; // receive time of each input
  normalizeMessage?: typeof normalizeMessage; // tests inject a throwing one
  normalizeUndo?: typeof normalizeUndo;
}

type Kind = 'message' | 'undo' | 'raw_only' | 'malformed';
type Job = { call: () => Promise<StreamEntryRef>; settle: (p: Promise<StreamEntryRef>) => void };
/** The appends a step issued: its input settles once they did. */
type Issued = Promise<unknown>[];

export class Ingress {
  private readonly o: Required<IngressOptions>;
  private tail: Promise<void> = Promise.resolve();
  private failure: { error: unknown } | null = null;
  /** Appends the writer refused as full, in call order. */
  private readonly buffer: Job[] = [];
  private pumping = false;
  /** Collects the appends issued by the step running now (set only while it runs synchronously). */
  private collecting: Issued | null = null;
  private steps = 0; // processing steps queued or running
  /** Raw references of messages inside the correlator, FIFO per message identity. */
  private readonly waiting = new Map<string, StreamEntryRef[]>();
  /** Recalls of a held message, by the recalled message's identity. */
  private readonly recalls = new Map<string, { event: InboundRecall; raw: StreamEntryRef }[]>();

  constructor(options: IngressOptions) {
    this.o = {
      now: () => new Date(),
      clock: () => performance.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      onError: () => undefined,
      maxQueued: DEFAULT_MAX_QUEUED,
      stallTimeoutMs: DEFAULT_STALL_TIMEOUT_MS,
      normalizeMessage,
      normalizeUndo,
      ...options,
    };
  }

  /** Durable or in-flight work not yet acknowledged: queued steps, held echoes, held recalls. */
  get awaiting(): number {
    let recalls = 0;
    for (const list of this.recalls.values()) recalls += list.length;
    return this.steps + this.o.correlator.heldCount + recalls;
  }

  /** Resolves once this message is durable and completed or held. */
  message(payload: unknown): Promise<void> {
    return this.ingest({ listener: 'message', payload }, 'message');
  }

  /** Resolves once the recall is completed or waits for its held target. */
  undo(payload: unknown): Promise<void> {
    return this.ingest({ listener: 'undo', payload }, 'undo');
  }

  /**
   * An `old_messages` batch: one raw entry per item, in order. Resolves once every item is durable
   * and completed or held (an empty batch after earlier steps). A batch that does not fit the step
   * backlog waits for room up to `stallTimeoutMs`; only a batch over `maxQueued` by itself fails
   * at once. A batch that is not an array is kept raw and rejected.
   */
  history(items: unknown, threadType: unknown): Promise<void> {
    if (!Array.isArray(items)) {
      return this.ingest({ listener: 'old_messages', threadType, payload: items }, 'malformed');
    }
    const admit = () => {
      const steps = items.map((payload: unknown) =>
        this.ingest({ listener: 'old_messages', threadType, payload }, 'message'),
      );
      if (steps.length === 0) steps.push(this.run(() => this.collect(() => undefined)));
      return Promise.all(steps).then(() => undefined);
    };
    if (this.failure || this.steps + items.length <= this.o.maxQueued) return admit();
    if (items.length > this.o.maxQueued) return this.reject(overloaded());
    return this.room(items.length).then(admit);
  }

  /** An auxiliary listener event (AUXILIARY_EVENTS): preserved raw, completed once durable. */
  auxiliary(listener: AuxiliaryEvent, payload: unknown): Promise<void> {
    if (!isAuxiliary(listener)) return Promise.reject(new IngressError('unknown_listener'));
    return this.ingest({ listener, payload }, 'raw_only');
  }

  /**
   * Right before the SDK send: ordered after every input received so far. The send notifications
   * and `sweep` never reject (fire and forget is safe): a failure is sticky and surfaces through
   * the inputs. `drain` rejects, so shutdown code learns that not everything was written.
   */
  sendStarted(send: PendingSend): Promise<void> {
    return this.quiet(() => this.o.correlator.begin(send));
  }

  sendCompleted(send: PendingSend, ids: SentIds): Promise<void> {
    return this.quiet(() => this.emit(this.o.correlator.complete(send, ids)));
  }

  sendFailed(send: Pick<PendingSend, 'channelAccountId' | 'externalMessageId'>): Promise<void> {
    return this.quiet(() => this.emit(this.o.correlator.fail(send)));
  }

  /** Run periodically: emits held self messages that can no longer wait. */
  sweep(): Promise<void> {
    return this.quiet(() => this.emit(this.o.correlator.sweep()));
  }

  /** Before a planned shutdown: emits every held message (and its recalls). */
  drain(): Promise<void> {
    return this.run(() => this.collect(() => this.emit(this.o.correlator.drain())));
  }

  private quiet(fn: () => void): Promise<void> {
    return this.run(() => this.collect(fn)).catch(() => undefined);
  }

  /** Runs a synchronous part of a step and returns the appends it issued. */
  private collect(fn: () => void): Issued {
    const issued: Issued = [];
    this.collecting = issued;
    try {
      fn();
    } finally {
      this.collecting = null;
    }
    return issued;
  }

  /** Waits (polling) until `n` more steps fit the backlog, at most `stallTimeoutMs`. */
  private async room(n: number): Promise<void> {
    const deadline = this.o.clock() + this.o.stallTimeoutMs;
    while (!this.failure && this.steps + n > this.o.maxQueued) {
      if (this.o.clock() >= deadline) return this.reject(overloaded());
      await this.o.sleep(ADMIT_POLL_MS);
    }
  }

  /** Makes `error` the sticky failure and rejects with it. */
  private reject(error: unknown): Promise<never> {
    this.fail(error);
    return Promise.reject(this.failure!.error);
  }

  private ingest(envelope: RawEnvelope, kind: Kind): Promise<void> {
    if (this.failure) return Promise.reject(this.failure.error);
    let receivedAt: string;
    try {
      receivedAt = this.o.now().toISOString(); // when the listener delivered it
    } catch (err) {
      return this.reject(err); // never a silent drop: the child restarts and catch-up refetches it
    }
    const raw = this.issue(() => this.o.writer.appendRaw(envelope));
    return this.run(async () => {
      const ref = await raw;
      return [raw, ...this.collect(() => this.process(envelope.payload, kind, ref, receivedAt))];
    });
  }

  private process(payload: unknown, kind: Kind, raw: StreamEntryRef, receivedAt: string): void {
    if (kind === 'raw_only') return this.complete(raw, 'raw_only');
    if (kind === 'malformed') return this.rejection('schema_mismatch', raw);
    const { scope } = this.o;
    if (kind === 'undo') {
      const result = this.normalize(() => this.o.normalizeUndo(scope, payload, receivedAt));
      if (!result.ok) return this.rejection(result.reason, raw);
      const target = trackKey(result.event, result.event.recalledMsgId);
      if (!this.waiting.has(target)) return this.append(result.event, raw);
      const held = this.recalls.get(target);
      if (held) held.push({ event: result.event, raw });
      else this.recalls.set(target, [{ event: result.event, raw }]);
      return;
    }
    const result = this.normalize(() => this.o.normalizeMessage(scope, payload, receivedAt));
    if (!result.ok) return this.rejection(result.reason, raw);
    const k = trackKey(result.event, result.event.externalEventId);
    const queue = this.waiting.get(k);
    if (queue) queue.push(raw);
    else this.waiting.set(k, [raw]);
    this.emit(this.o.correlator.accept(result.event));
  }

  /** A normalizer must not throw; if one does, the raw entry is rejected, never skipped. */
  private normalize<T>(fn: () => NormalizeResult<T>): NormalizeResult<T> {
    try {
      return fn();
    } catch {
      return { ok: false, reason: 'schema_mismatch' };
    }
  }

  private rejection(reason: NormalizeRejection, raw: StreamEntryRef): void {
    this.issue(
      () => this.o.writer.appendRejection(reason, raw).then(() => raw),
      () => this.complete(raw, 'rejected'),
    );
  }

  private append(event: InboundMessage | InboundRecall, raw: StreamEntryRef): void {
    this.issue(
      () => this.o.writer.appendEvent(event, raw),
      (ref) => this.complete(raw, ref.deadLetter ? 'dead_letter' : 'event'),
    );
  }

  /** Each emitted message with its own raw reference; recalls once no copy of it is held. */
  private emit(messages: readonly InboundMessage[]): void {
    for (const message of messages) {
      const k = trackKey(message, message.externalEventId);
      const queue = this.waiting.get(k);
      const raw = queue?.shift();
      if (!raw) throw new IngressError('untracked_message');
      if (queue?.length === 0) this.waiting.delete(k);
      this.append(message, raw);
      if (this.waiting.has(k)) continue;
      for (const recall of this.recalls.get(k) ?? []) this.append(recall.event, recall.raw);
      this.recalls.delete(k);
    }
  }

  /**
   * Issues an append now, or buffers it behind earlier refused ones; `then` runs once it is
   * written. A failure becomes sticky here, so callers may ignore the result.
   */
  private issue(
    call: () => Promise<StreamEntryRef>,
    then: (ref: StreamEntryRef) => void = () => undefined,
  ): Promise<StreamEntryRef> {
    let settle!: Job['settle'];
    const done = new Promise<StreamEntryRef>((resolve) => (settle = resolve));
    done.then(then, (err: unknown) => this.fail(err));
    this.collecting?.push(done);
    if (this.failure) settle(Promise.reject(this.failure.error));
    else if (this.buffer.length === 0 && this.o.writer.accepting) settle(this.call(call));
    else if (this.buffer.length >= this.o.maxQueued) this.fail(overloaded(), settle);
    else {
      this.buffer.push({ call, settle });
      void this.pump();
    }
    return done;
  }

  private call(call: () => Promise<StreamEntryRef>): Promise<StreamEntryRef> {
    try {
      return call();
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /** Drains the buffer in order while the writer accepts; backs off while it reports `backpressure`. */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    let since: number | null = null;
    try {
      for (let attempt = 0; this.buffer.length > 0 && !this.failure;) {
        const head = this.buffer[0]!;
        // A refused append has no side effect: calling it tells why the writer refuses.
        const accepting = this.o.writer.accepting;
        const result = this.call(head.call);
        let err: unknown = null;
        if (!accepting)
          err = await result.then(
            () => null,
            (e: unknown) => e,
          );
        if (err === null || !isBackpressure(err)) {
          this.buffer.shift();
          head.settle(result); // written, or a final error that turns sticky
          since = null;
          attempt = 0;
          continue;
        }
        since ??= this.o.clock();
        if (this.o.clock() - since >= this.o.stallTimeoutMs) return this.fail(overloaded());
        await this.o.sleep(Math.min(BACKPRESSURE_MAX_MS, BACKPRESSURE_BASE_MS * 2 ** attempt++));
      }
    } catch (err) {
      this.fail(err);
    } finally {
      this.pumping = false;
    }
  }

  /** Sticky: rejects every buffered append (and `extra`) with the first error. */
  private fail(error: unknown, extra?: Job['settle']): void {
    this.failure ??= { error };
    const refused = () => Promise.reject(this.failure!.error);
    for (const job of this.buffer.splice(0)) job.settle(refused());
    extra?.(refused());
  }

  /** The caller's callback failing never stops ingestion: the entry is durable either way. */
  private complete(raw: StreamEntryRef, outcome: IngressOutcome): void {
    if (this.failure) return; // nothing is acknowledged after a failure
    try {
      this.o.onComplete(raw, raw.deadLetter ? 'dead_letter' : outcome);
    } catch (err) {
      try {
        this.o.onError(err);
      } catch {
        // a throwing onError must not stop ingestion either
      }
    }
  }

  /**
   * One processing step at a time, in call order; the first failure stops every later step. The
   * result settles after the step and the appends it issued, never on later inputs.
   */
  private run(step: () => Promise<Issued> | Issued): Promise<void> {
    if (this.failure) return Promise.reject(this.failure.error);
    if (this.steps >= this.o.maxQueued) return this.reject(overloaded());
    this.steps++;
    const next = this.tail.then(() => {
      if (this.failure) throw this.failure.error;
      return step();
    });
    this.tail = next.then(
      () => void this.steps--,
      (error: unknown) => void (this.steps--, this.fail(error)),
    );
    return next.then(async (issued) => void (await Promise.all(issued)));
  }
}
