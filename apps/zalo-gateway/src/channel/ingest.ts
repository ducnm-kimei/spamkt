// Listener input → durable stream (invariants 4, 5; stream.ts contract items 2–4 and 7). The zca-js
// adapter (S0-10g8/g9) calls this with the listener's arguments as received; nothing here imports
// zca-js. Per input, in arrival order:
//   1. `appendRaw` is ENQUEUED synchronously, before normalization or correlation, wrapped as
//      `{ listener, payload }` (`old_messages`: one entry per item, plus the batch `threadType`), so
//      the worker can tell a raw-only auxiliary entry from a message still waiting for its event.
//   2. Once that raw entry is durable: normalize. `ok: false`, or a normalizer that throws, is
//      recorded with `appendRejection` and the raw reference; an invalid event is never built.
//   3. Messages go through the echo correlator. Customer messages and recalls are appended at once;
//      a held self message keeps its raw reference here until the correlator emits it (on a later
//      input, `sendCompleted`, `sendFailed`, `sweep` or `drain`), so it never blocks other threads.
//   4. `onComplete(raw, outcome)` is called once per raw entry, only after its event or rejection
//      append resolved (raw-only auxiliary entries: after the raw append). It is the only signal
//      that may release the entry (future XACK, catch-up cursor).
// A durable-write failure (raw, event or rejection append) is sticky: the call rejects, every later
// call rejects with the same error and no completion is released after it. The child must exit;
// the restarted child's catch-up refetches what was not completed. Nothing here logs.
import type { InboundMessage } from '@spamkt/shared';
import type { EventStreamWriter, StreamEntryRef } from '../stream.js';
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
  'begin' | 'complete' | 'fail' | 'sweep' | 'drain' | 'accept'
>;

/** What became of a raw entry once it may be released. */
export type IngressOutcome = 'event' | 'rejected' | 'raw_only';

export interface IngressOptions {
  writer: IngressWriter;
  correlator: IngressCorrelator;
  /** Trusted scope from the configuration (never the payload). */
  scope: NormalizeScope;
  onComplete: (raw: StreamEntryRef, outcome: IngressOutcome) => void;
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

type Kind = 'message' | 'undo' | 'raw_only' | 'malformed';

/** Identity the correlator keeps on every message it returns (it spreads the input). */
const trackKey = (m: InboundMessage) =>
  [m.channelAccountId, m.threadType, m.threadId, m.externalEventId].join('\u0000');

export class Ingress {
  private readonly o: Required<IngressOptions>;
  private tail: Promise<void> = Promise.resolve();
  private failure: { error: unknown } | null = null;
  /** Raw references of messages inside the correlator, FIFO per message identity. */
  private readonly waiting = new Map<string, StreamEntryRef[]>();
  private waitingCount = 0;

  constructor(options: IngressOptions) {
    this.o = {
      now: () => new Date(),
      normalizeMessage,
      normalizeUndo,
      ...options,
    };
  }

  /** Raw entries durable but not yet released (held self messages), for health metrics. */
  get awaiting(): number {
    return this.waitingCount;
  }

  /** Resolves once this message is completed or held by the correlator. */
  message(payload: unknown): Promise<void> {
    return this.ingest({ listener: 'message', payload }, 'message');
  }

  undo(payload: unknown): Promise<void> {
    return this.ingest({ listener: 'undo', payload }, 'undo');
  }

  /**
   * An `old_messages` batch: one raw entry per item, in order. Resolves once every item is durable
   * and completed or held (the liveness probe may count it as an answer then); a held self item
   * completes later. A batch that is not an array is kept as one raw entry and rejected.
   */
  history(items: unknown, threadType: unknown): Promise<void> {
    if (!Array.isArray(items)) {
      return this.ingest({ listener: 'old_messages', threadType, payload: items }, 'malformed');
    }
    const steps = items.map((payload: unknown) =>
      this.ingest({ listener: 'old_messages', threadType, payload }, 'message'),
    );
    return Promise.all(steps).then(() => undefined);
  }

  /** An auxiliary listener event (AUXILIARY_EVENTS): preserved raw, completed once durable. */
  auxiliary(listener: AuxiliaryEvent, payload: unknown): Promise<void> {
    if (typeof listener !== 'string' || !AUXILIARY.has(listener)) {
      return Promise.reject(new IngressError('unknown_listener', 'unknown listener event'));
    }
    return this.ingest({ listener, payload }, 'raw_only');
  }

  /** Right before the SDK send: synchronous, so an echo arriving next is held, not misfiled. */
  sendStarted(send: PendingSend): void {
    this.o.correlator.begin(send);
  }

  sendCompleted(send: PendingSend, ids: SentIds): Promise<void> {
    return this.flush(() => this.o.correlator.complete(send, ids));
  }

  sendFailed(send: Pick<PendingSend, 'channelAccountId' | 'externalMessageId'>): Promise<void> {
    return this.flush(() => this.o.correlator.fail(send));
  }

  /** Run periodically: emits held self messages that can no longer wait. */
  sweep(): Promise<void> {
    return this.flush(() => this.o.correlator.sweep());
  }

  /** Before a planned shutdown: emits and completes every held message. */
  drain(): Promise<void> {
    return this.flush(() => this.o.correlator.drain());
  }

  private ingest(envelope: RawEnvelope, kind: Kind): Promise<void> {
    if (this.failure) return Promise.reject(this.failure.error);
    let raw: Promise<StreamEntryRef>;
    let receivedAt: string;
    try {
      receivedAt = this.o.now().toISOString();
      // Enqueued now, in arrival order, before anything reads the payload.
      raw = this.o.writer.appendRaw(envelope);
    } catch (err) {
      raw = Promise.reject(err);
      receivedAt = '';
    }
    raw.catch(() => undefined); // surfaced by the step below, never unhandled
    return this.run(async () => this.process(envelope.payload, kind, await raw, receivedAt));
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
      await this.o.writer.appendEvent(result.event, raw);
      return this.complete(raw, 'event');
    }
    const result = this.normalize(() => this.o.normalizeMessage(scope, payload, receivedAt));
    if (!result.ok) return this.reject(result.reason, raw);
    const k = trackKey(result.event);
    this.waiting.set(k, [...(this.waiting.get(k) ?? []), raw]);
    this.waitingCount++;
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
    await this.o.writer.appendRejection(reason, raw);
    this.complete(raw, 'rejected');
  }

  /** Appends each emitted message with its own raw reference, then releases that entry. */
  private async emit(messages: readonly InboundMessage[]): Promise<void> {
    for (const message of messages) {
      const k = trackKey(message);
      const queue = this.waiting.get(k);
      const raw = queue?.shift();
      if (!raw) throw new IngressError('untracked_message', 'emitted message has no raw entry');
      if (queue?.length === 0) this.waiting.delete(k);
      this.waitingCount--;
      await this.o.writer.appendEvent(message, raw);
      this.complete(raw, 'event');
    }
  }

  private complete(raw: StreamEntryRef, outcome: IngressOutcome): void {
    this.o.onComplete(raw, outcome);
  }

  private flush(emitted: () => InboundMessage[]): Promise<void> {
    if (this.failure) return Promise.reject(this.failure.error);
    return this.run(() => this.emit(emitted()));
  }

  /** One step at a time, in call order; the first failure stops every later step. */
  private run(step: () => Promise<void>): Promise<void> {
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
