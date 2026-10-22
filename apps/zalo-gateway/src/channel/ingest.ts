// Listener input → durable stream (invariants 4, 5; stream.ts contract items 2–4 and 7). The zca-js
// adapter (S0-10g8/g9) calls this with the listener's arguments as received; nothing here imports
// zca-js. Every call (inputs, send notifications, sweep, drain) is one step of a single chain, run
// in call order. Per input:
//   1. `appendRaw` FIRST, before normalization or correlation, wrapped as `{ listener, payload }`
//      (`old_messages`: one entry per item, plus the batch `threadType`), so the worker can tell a
//      raw-only auxiliary entry from a message still waiting for its event.
//   2. Once that raw entry is durable: normalize. `ok: false`, or a normalizer that throws, is
//      recorded with `appendRejection` and the raw reference; an invalid event is never built.
//   3. Messages go through the echo correlator. Customer messages are appended at once; a held self
//      message keeps its raw reference here until the correlator emits it (on a later input,
//      `sendCompleted`, `sendFailed`, `sweep` or `drain`), so it never blocks other threads. A
//      recall of a held message waits for it and is appended right after it, never before.
//   4. `onComplete(raw, outcome)` is called once per raw entry, only after its event or rejection
//      append resolved (raw-only auxiliary entries: after the raw append). It is the only signal
//      that may release the entry (future XACK, catch-up cursor). If it throws, `onError` gets the
//      error and ingestion continues: the entry is durable either way.
// Writer `backpressure` is transient: the append is retried after a bounded backoff, in place, so
// order is kept. Any other durable-write failure (raw, event or rejection append) is sticky: the
// call rejects, every later call rejects with the same error and no completion is released after
// it. The child must exit; the restarted child's catch-up refetches what was not completed.
// Nothing here logs.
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
  'appendRaw' | 'appendEvent' | 'appendRejection'
>;
export type IngressCorrelator = Pick<
  EchoCorrelator,
  'begin' | 'complete' | 'fail' | 'sweep' | 'drain' | 'accept' | 'heldCount'
>;

/** What became of a raw entry once it may be released. */
export type IngressOutcome = 'event' | 'rejected' | 'raw_only';

export interface IngressOptions {
  writer: IngressWriter;
  correlator: IngressCorrelator;
  /** Trusted scope from the configuration (never the payload). */
  scope: NormalizeScope;
  onComplete: (raw: StreamEntryRef, outcome: IngressOutcome) => void;
  /** Gets what `onComplete` threw (a caller bug); must not log payload content. */
  onError?: (err: unknown) => void;
  sleep?: (ms: number) => Promise<void>; // backoff while the writer reports backpressure
  now?: () => Date; // receive time of each input
  normalizeMessage?: typeof normalizeMessage; // tests inject a throwing one
  normalizeUndo?: typeof normalizeUndo;
}

export type IngressErrorCode =
  | 'unknown_listener' // a caller bug: not sticky, nothing written
  | 'untracked_message'; // the correlator emitted a message we never gave it: sticky

export class IngressError extends Error {
  override readonly name = 'IngressError';
  constructor(
    readonly code: IngressErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Backoff while the writer is full: doubles from the base, never longer than the max. */
export const BACKPRESSURE_BASE_MS = 20;
export const BACKPRESSURE_MAX_MS = 1000;

type Kind = 'message' | 'undo' | 'raw_only' | 'malformed';
type Thread = Pick<InboundMessage, 'channelAccountId' | 'threadType' | 'threadId'>;

/** Identity the correlator keeps on every message it returns (it spreads the input). */
const trackKey = (t: Thread, msgId: string) =>
  [t.channelAccountId, t.threadType, t.threadId, msgId].join('\u0000');

const isBackpressure = (err: unknown) =>
  err instanceof StreamWriteError && err.code === 'backpressure';

export class Ingress {
  private readonly o: Required<IngressOptions>;
  private tail: Promise<void> = Promise.resolve();
  private failure: { error: unknown } | null = null;
  /** Raw references of messages inside the correlator, FIFO per message identity. */
  private readonly waiting = new Map<string, StreamEntryRef[]>();
  /** Recalls of a held message, by the recalled message's identity: appended right after it. */
  private readonly recalls = new Map<string, { event: InboundRecall; raw: StreamEntryRef }[]>();

  constructor(options: IngressOptions) {
    this.o = {
      now: () => new Date(),
      normalizeMessage,
      normalizeUndo,
      onError: () => undefined,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...options,
    };
  }

  /** Held self messages (raw entries durable, not yet released), for health metrics. */
  get awaiting(): number {
    return this.o.correlator.heldCount;
  }

  /** Resolves once this message is completed or held by the correlator. */
  message(payload: unknown): Promise<void> {
    return this.ingest({ listener: 'message', payload }, 'message');
  }

  /** Resolves once the recall is completed or waits for its held target. */
  undo(payload: unknown): Promise<void> {
    return this.ingest({ listener: 'undo', payload }, 'undo');
  }

  /**
   * An `old_messages` batch: one raw entry per item, in order. Resolves once every earlier input
   * and every item is durable and completed or held (the liveness probe may count it as an answer
   * then; an empty batch goes through the same chain); a held self item completes later. A batch
   * that is not an array is kept as one raw entry and rejected.
   */
  history(items: unknown, threadType: unknown): Promise<void> {
    if (!Array.isArray(items)) {
      return this.ingest({ listener: 'old_messages', threadType, payload: items }, 'malformed');
    }
    const steps = items.map((payload: unknown) =>
      this.ingest({ listener: 'old_messages', threadType, payload }, 'message'),
    );
    if (steps.length === 0) steps.push(this.run(() => Promise.resolve()));
    return Promise.all(steps).then(() => undefined);
  }

  /** An auxiliary listener event (AUXILIARY_EVENTS): preserved raw, completed once durable. */
  auxiliary(listener: AuxiliaryEvent, payload: unknown): Promise<void> {
    if (typeof listener !== 'string' || !AUXILIARY.has(listener)) {
      return Promise.reject(new IngressError('unknown_listener', 'unknown listener event'));
    }
    return this.ingest({ listener, payload }, 'raw_only');
  }

  /**
   * Call right before the SDK send (no need to await it first): queued after every input received
   * so far, so a self message that arrived before the send is not held as its echo, and before any
   * echo that arrives after it.
   */
  sendStarted(send: PendingSend): Promise<void> {
    return this.run(() => Promise.resolve(this.o.correlator.begin(send)));
  }

  sendCompleted(send: PendingSend, ids: SentIds): Promise<void> {
    return this.run(() => this.emit(this.o.correlator.complete(send, ids)));
  }

  sendFailed(send: Pick<PendingSend, 'channelAccountId' | 'externalMessageId'>): Promise<void> {
    return this.run(() => this.emit(this.o.correlator.fail(send)));
  }

  /** Run periodically: emits held self messages that can no longer wait. */
  sweep(): Promise<void> {
    return this.run(() => this.emit(this.o.correlator.sweep()));
  }

  /** Before a planned shutdown: emits and completes every held message (and its recalls). */
  drain(): Promise<void> {
    return this.run(() => this.emit(this.o.correlator.drain()));
  }

  private ingest(envelope: RawEnvelope, kind: Kind): Promise<void> {
    let receivedAt: string;
    try {
      receivedAt = this.o.now().toISOString(); // when the listener delivered it
    } catch (err) {
      return Promise.reject(err);
    }
    return this.run(async () => {
      const raw = await this.durable(() => this.o.writer.appendRaw(envelope));
      await this.process(envelope.payload, kind, raw, receivedAt);
    });
  }

  private async process(
    payload: unknown,
    kind: Kind,
    raw: StreamEntryRef,
    receivedAt: string,
  ): Promise<void> {
    if (kind === 'raw_only') return this.complete(raw, 'raw_only');
    if (kind === 'malformed') return this.reject('schema_mismatch', raw);
    const { scope } = this.o;
    if (kind === 'undo') {
      const result = this.normalize(() => this.o.normalizeUndo(scope, payload, receivedAt));
      if (!result.ok) return this.reject(result.reason, raw);
      const target = trackKey(result.event, result.event.recalledMsgId);
      if (!this.waiting.has(target)) return this.append(result.event, raw);
      const held = this.recalls.get(target) ?? [];
      this.recalls.set(target, [...held, { event: result.event, raw }]);
      return;
    }
    const result = this.normalize(() => this.o.normalizeMessage(scope, payload, receivedAt));
    if (!result.ok) return this.reject(result.reason, raw);
    const k = trackKey(result.event, result.event.externalEventId);
    this.waiting.set(k, [...(this.waiting.get(k) ?? []), raw]);
    await this.emit(this.o.correlator.accept(result.event));
  }

  /** A normalizer must not throw; if one does, the raw entry is rejected, never skipped. */
  private normalize<T>(fn: () => NormalizeResult<T>): NormalizeResult<T> {
    try {
      return fn();
    } catch {
      return { ok: false, reason: 'schema_mismatch' };
    }
  }

  private async reject(reason: NormalizeRejection, raw: StreamEntryRef): Promise<void> {
    await this.durable(() => this.o.writer.appendRejection(reason, raw));
    this.complete(raw, 'rejected');
  }

  private async append(event: InboundMessage | InboundRecall, raw: StreamEntryRef): Promise<void> {
    await this.durable(() => this.o.writer.appendEvent(event, raw));
    this.complete(raw, 'event');
  }

  /** Appends each emitted message with its own raw reference, then the recalls waiting for it. */
  private async emit(messages: readonly InboundMessage[]): Promise<void> {
    for (const message of messages) {
      const k = trackKey(message, message.externalEventId);
      const queue = this.waiting.get(k);
      const raw = queue?.shift();
      if (!raw) throw new IngressError('untracked_message', 'emitted message has no raw entry');
      if (queue?.length === 0) this.waiting.delete(k);
      await this.append(message, raw);
      const recalls = this.recalls.get(k) ?? [];
      this.recalls.delete(k);
      for (const recall of recalls) await this.append(recall.event, recall.raw);
    }
  }

  /** Retries an append the writer refused as full; any other rejection is final. */
  private async durable<T>(append: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await append();
      } catch (err) {
        if (!isBackpressure(err)) throw err;
        const delay = Math.min(
          BACKPRESSURE_MAX_MS,
          BACKPRESSURE_BASE_MS * 2 ** Math.min(attempt, 16),
        );
        await this.o.sleep(delay);
      }
    }
  }

  /** The caller's callback failing never stops ingestion: the entry is durable either way. */
  private complete(raw: StreamEntryRef, outcome: IngressOutcome): void {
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

  /** One step at a time, in call order; the first failure stops every later step. */
  private run(step: () => Promise<void>): Promise<void> {
    if (this.failure) return Promise.reject(this.failure.error);
    const next = this.tail.then(() => {
      if (this.failure) throw this.failure.error;
      return step();
    });
    this.tail = next.catch((error: unknown) => {
      this.failure ??= { error };
    });
    return next;
  }
}
