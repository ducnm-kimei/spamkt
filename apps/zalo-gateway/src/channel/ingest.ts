// Listener input → durable stream (invariants 4, 5; stream.ts contract items 2–4, 7), called by the
// zca-js adapter (S0-10g8/g9) with the listener's arguments as received; no zca-js import here.
// • Appends (raw, event, rejection) are issued in call order without awaiting earlier ones (the
//   writer keeps order). A raw append is issued on arrival as `{ listener, payload }` (`old_messages`:
//   one per item, plus the batch `threadType`), so raw-only auxiliary entries are recognizable.
// • Processing (normalize, correlate, send notifications, sweep, drain) runs one step at a time in
//   call order; an input's step starts only once ITS raw append resolved (raw first).
// `ok: false` or a throwing normalizer → `appendRejection` with the raw reference (never an invalid
// event). A held self message keeps its raw reference until the correlator emits it, without
// blocking other inputs; a recall of it is appended only after every held copy of it.
// `onComplete(raw, outcome)` fires once per raw entry, after its own event/rejection append (raw-only:
// the raw append). It is a PER-ENTRY acknowledgement (XACK, S0-10g7), never a cursor: entries
// complete out of order. If it throws, `onError` gets the error and ingestion continues.
// Writer `backpressure` is transient: refused appends wait in a bounded buffer, retried in order with
// backoff. A backlog over `maxQueued` or a stall over `stallTimeoutMs` → `ingest_overloaded`. That,
// any other durable-write failure or a throwing clock is sticky: inputs reject, nothing completes
// after it, the child exits and catch-up refetches what was not completed. Nothing here logs.
import type { InboundMessage, InboundRecall } from '@spamkt/shared';
import { StreamWriteError, type EventStreamWriter, type StreamEntryRef } from '../stream.js';
import {
  normalizeMessage,
  normalizeUndo,
  type NormalizeRejection,
  type NormalizeResult,
  type NormalizeScope,
} from './normalize.js';
import type { EchoCorrelator, PendingSend, SentIds } from './origin.js';

/**
 * zca-js 2.2.0 listener events kept as raw only (no normalized event yet). Not listed on purpose:
 * `cipher_key` (key material, never stored), `typing` (ephemeral, high volume, no state),
 * `upload_attachment` (our own send internals) and the session events the lifecycle handles.
 */
export const AUXILIARY_EVENTS = [
  'reaction',
  'old_reactions',
  'seen_messages',
  'delivered_messages',
  'friend_event',
  'group_event',
] as const;
export type AuxiliaryEvent = (typeof AUXILIARY_EVENTS)[number];
const AUXILIARY: ReadonlySet<string> = new Set(AUXILIARY_EVENTS);

export type RawListener = 'message' | 'undo' | 'old_messages' | AuxiliaryEvent;

/** The record `appendRaw` receives: the listener name and its argument exactly as received. */
export interface RawEnvelope {
  listener: RawListener;
  /** `old_messages` only: the listener's second argument, as received. */
  threadType?: unknown;
  payload: unknown;
}

export type IngressWriter = Pick<
  EventStreamWriter,
  'appendRaw' | 'appendEvent' | 'appendRejection' | 'accepting'
>;
export type IngressCorrelator = Pick<
  EchoCorrelator,
  'begin' | 'complete' | 'fail' | 'sweep' | 'drain' | 'accept' | 'heldCount'
>;

/** What became of a raw entry once it may be acknowledged. */
export type IngressOutcome = 'event' | 'dead_letter' | 'rejected' | 'raw_only';

export const DEFAULT_MAX_QUEUED = 1000;
export const DEFAULT_STALL_TIMEOUT_MS = 30_000;
/** Backoff while the writer is full: doubles from the base, never longer than the max. */
export const BACKPRESSURE_BASE_MS = 20;
export const BACKPRESSURE_MAX_MS = 1000;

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
  /** Longest continuous writer backpressure before `ingest_overloaded`. */
  stallTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number; // monotonic ms for the stall deadline
  now?: () => Date; // receive time of each input
  normalizeMessage?: typeof normalizeMessage; // tests inject a throwing one
  normalizeUndo?: typeof normalizeUndo;
}

export type IngressErrorCode =
  | 'unknown_listener' // a caller bug: not sticky, nothing written
  | 'untracked_message' // the correlator emitted a message we never gave it: sticky
  | 'ingest_overloaded'; // backlog over maxQueued or writer stalled past stallTimeoutMs: sticky

export class IngressError extends Error {
  override readonly name = 'IngressError';
  constructor(readonly code: IngressErrorCode) {
    super(code); // a stable code, never payload text
  }
}

type Kind = 'message' | 'undo' | 'raw_only' | 'malformed';
type Thread = Pick<InboundMessage, 'channelAccountId' | 'threadType' | 'threadId'>;
type Job = { call: () => Promise<StreamEntryRef>; settle: (p: Promise<StreamEntryRef>) => void };

/** Identity the correlator keeps on every message it returns (it spreads the input). */
const trackKey = (t: Thread, msgId: string) =>
  [t.channelAccountId, t.threadType, t.threadId, msgId].join('\u0000');

const isBackpressure = (err: unknown) =>
  err instanceof StreamWriteError && err.code === 'backpressure';

const overloaded = () => new IngressError('ingest_overloaded');

export class Ingress {
  private readonly o: Required<IngressOptions>;
  private tail: Promise<void> = Promise.resolve();
  private failure: { error: unknown } | null = null;
  /** Appends the writer refused as full, in call order. */
  private readonly buffer: Job[] = [];
  private pumping = false;
  /** The latest issued append: the writer settles in order, so it settles after all earlier ones. */
  private lastIssued: Promise<unknown> = Promise.resolve();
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

  /** Resolves once this message (and every earlier append) is durable, completed or held. */
  message(payload: unknown): Promise<void> {
    return this.ingest({ listener: 'message', payload }, 'message');
  }

  /** Resolves once the recall is completed or waits for its held target. */
  undo(payload: unknown): Promise<void> {
    return this.ingest({ listener: 'undo', payload }, 'undo');
  }

  /**
   * An `old_messages` batch: one raw entry per item, in order. Resolves once every earlier input
   * and every item is durable and completed or held (an empty batch too, through the same stages);
   * a held self item completes later. A batch that is not an array is kept raw and rejected.
   */
  history(items: unknown, threadType: unknown): Promise<void> {
    if (!Array.isArray(items)) {
      return this.ingest({ listener: 'old_messages', threadType, payload: items }, 'malformed');
    }
    const steps = items.map((payload: unknown) =>
      this.ingest({ listener: 'old_messages', threadType, payload }, 'message'),
    );
    if (steps.length === 0) steps.push(this.run(() => undefined));
    return Promise.all(steps).then(() => undefined);
  }

  /** An auxiliary listener event (AUXILIARY_EVENTS): preserved raw, completed once durable. */
  auxiliary(listener: AuxiliaryEvent, payload: unknown): Promise<void> {
    if (typeof listener !== 'string' || !AUXILIARY.has(listener)) {
      return Promise.reject(new IngressError('unknown_listener'));
    }
    return this.ingest({ listener, payload }, 'raw_only');
  }

  /**
   * Right before the SDK send: ordered after every input received so far. The send notifications
   * never reject (fire and forget is safe): a failure is sticky and surfaces through the inputs.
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
    return this.run(() => this.emit(this.o.correlator.sweep()));
  }

  /** Before a planned shutdown: emits every held message (and its recalls). */
  drain(): Promise<void> {
    return this.run(() => this.emit(this.o.correlator.drain()));
  }

  private quiet(step: () => void): Promise<void> {
    return this.run(step).catch(() => undefined);
  }

  private ingest(envelope: RawEnvelope, kind: Kind): Promise<void> {
    if (this.failure) return Promise.reject(this.failure.error);
    let receivedAt: string;
    try {
      receivedAt = this.o.now().toISOString(); // when the listener delivered it
    } catch (err) {
      this.fail(err); // never a silent drop: the child restarts and catch-up refetches it
      return Promise.reject(err);
    }
    const raw = this.issue(() => this.o.writer.appendRaw(envelope));
    return this.run(async () => this.process(envelope.payload, kind, await raw, receivedAt));
  }

  private process(payload: unknown, kind: Kind, raw: StreamEntryRef, receivedAt: string): void {
    if (kind === 'raw_only') return this.complete(raw, 'raw_only');
    if (kind === 'malformed') return this.reject('schema_mismatch', raw);
    const { scope } = this.o;
    if (kind === 'undo') {
      const result = this.normalize(() => this.o.normalizeUndo(scope, payload, receivedAt));
      if (!result.ok) return this.reject(result.reason, raw);
      const target = trackKey(result.event, result.event.recalledMsgId);
      if (!this.waiting.has(target)) return this.append(result.event, raw);
      const held = this.recalls.get(target);
      if (held) held.push({ event: result.event, raw });
      else this.recalls.set(target, [{ event: result.event, raw }]);
      return;
    }
    const result = this.normalize(() => this.o.normalizeMessage(scope, payload, receivedAt));
    if (!result.ok) return this.reject(result.reason, raw);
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

  private reject(reason: NormalizeRejection, raw: StreamEntryRef): void {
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
    this.lastIssued = done;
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
      this.o.onComplete(raw, outcome);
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
   * result settles after the step and every append issued so far.
   */
  private run(step: () => Promise<void> | void): Promise<void> {
    if (this.failure) return Promise.reject(this.failure.error);
    if (this.steps >= this.o.maxQueued) {
      this.fail(overloaded());
      return Promise.reject(this.failure!.error);
    }
    this.steps++;
    const next = this.tail.then(async () => {
      if (this.failure) throw this.failure.error;
      await step();
    });
    this.tail = next.catch((error: unknown) => this.fail(error)).finally(() => void this.steps--);
    return next.then(async () => {
      await this.lastIssued;
      if (this.failure) throw this.failure.error;
    });
  }
}
