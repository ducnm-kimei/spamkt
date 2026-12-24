// Listener input → durable stream (invariants 4, 5, 7; stream.ts contract items 2–8), called by the
// zca-js adapter (S0-10g8/g9) with the listener's arguments as received; no zca-js import here.
// • Every public call enqueues ONE command into one bounded FIFO, run by one pump; a full queue
//   (pending barriers included) is a sticky `ingest_overloaded`, and no progress (a step done, an
//   admission granted, an append durable) for `stallTimeoutMs` while commands or outputs wait a
//   sticky `ingest_stalled`; it exceeds the writer's own bound, so a writer fault is reported
//   first. An `old_messages` batch is one
//   command issuing items one by one, skipping accepted ids and identical durable rejections.
//   Inputs are copied (structuredClone) and stamped with their receive time on arrival (kept in
//   the raw envelope as `receivedAt`, so a replay reuses it).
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
// • Send notifications and `sweep` run in that same order: `sendStarted` resolves once `begin` ran
//   after every earlier input's raw step; the adapter calls the SDK only then (S0-10g8). A send of
//   another account than the trusted scope rejects that call only (`scope_mismatch`: do not send).
// • `replay` (S0-10g7, raw-consumer.ts) re-processes an entry already in the stream: no new raw.
// • message/undo/auxiliary resolve on their own entry's durability (a held echo stays pending).
//   history (also empty), drain: a barrier over every entry issued before it; it drains held
//   echoes first (provisional `other_device`, the core upgrades it) and ignores later work.
// • The first durable-write, admission, clock, correlator or overload error is sticky: `onFatal`
//   once, at once; pending calls reject with it, no completion after it. Returned promises are
//   observed (ignoring one never raises unhandledRejection). Nothing here logs.
import { createHash } from 'node:crypto';
import { redactPortalCodes, sendCommandSchema, type InboundMessage } from '@spamkt/shared';
import { z } from 'zod';
import { StallTimer, type Timer } from '../stall.js';
import {
  positiveInt,
  toJson,
  type EventStreamWriter,
  type RejectionRef,
  type StreamEntryRef,
} from '../stream.js';
import {
  DEFAULT_MAX_COMMANDS,
  DEFAULT_OUTPUT_WINDOW,
  STALL_MARGIN_MS,
  IngressError,
  isAuxiliary,
  type AuxiliaryEvent,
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
import type { Correlated, PendingSend, SentIds } from './origin.js';

export * from './ingest-types.js';

export type IngressWriter = Pick<
  EventStreamWriter,
  'admit' | 'appendRaw' | 'appendEvent' | 'appendRejection' | 'maxStallMs'
>;
/** What the ingress calls; an `EchoCorrelator<EntryContext>` is one. */
export interface IngressCorrelator {
  accept(message: InboundMessage, context: EntryContext): Correlated<EntryContext>[];
  drain(): Correlated<EntryContext>[];
  begin(send: PendingSend): void;
  complete(send: PendingSend, ids: SentIds): Correlated<EntryContext>[];
  fail(
    send: Pick<PendingSend, 'channelAccountId' | 'externalMessageId'>,
  ): Correlated<EntryContext>[];
  sweep(): Correlated<EntryContext>[];
}

export const DEFAULT_RECENT_IDS = 5000;

export interface IngressOptions {
  recentIds?: number;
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
  /** > writer.maxStallMs (its own fault is reported first); default: that + STALL_MARGIN_MS. */
  stallTimeoutMs?: number;
  clock?: () => number; // monotonic ms for the stall bound
  timer?: Timer; // an unref'd setTimeout by default (an idle ingress keeps no timer anyway)
  now?: () => Date; // receive time, read on arrival (enqueue)
  normalizeMessage?: typeof normalizeMessage; // tests inject throwing ones
  normalizeUndo?: typeof normalizeUndo;
  /**
   * Optional async enrichment of one ready event before its append (sticker image URL lookup).
   * Runs off the ingest pump, inside the output window; undefined = not applicable, and a failed
   * enrichment keeps the original event.
   */
  enrichMessage?: (message: InboundMessage) => Promise<InboundMessage> | undefined;
}

type Mode = 'message' | 'undo' | 'malformed' | 'raw_only';
interface Waiter {
  resolve: () => void;
  reject: (err: unknown) => void;
}
/** `next` runs one step; true once the command is done and leaves the queue. */
interface Command extends Waiter {
  next: (self: Waiter) => Promise<boolean>;
}

// A send notification's identity, checked before queuing; parsing also copies it (unknown keys and
// the content are dropped). `SentIds`: either id may be null or absent (zca without msgId).
const SEND = z.object(
  sendCommandSchema.pick({
    channelAccountId: true,
    externalMessageId: true,
    origin: true,
    threadType: true,
    threadId: true,
  }).shape,
);
const SEND_ID = SEND.pick({ channelAccountId: true, externalMessageId: true });
const SENT_IDS = z.object({
  externalEventId: z.string().nullish(),
  cliMsgId: z.string().nullish(),
});

/** Untrusted payloads may have throwing getters; invalid ids never deduplicate. */
function messageKey(payload: unknown): string | undefined {
  try {
    if (typeof payload !== 'object' || payload === null) return undefined;
    const data: unknown = (payload as { data?: unknown }).data;
    if (typeof data !== 'object' || data === null) return undefined;
    const id: unknown = (data as { msgId?: unknown }).msgId;
    if (typeof id === 'string' && /^\d{1,32}$/.test(id)) return id;
    if (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0) return String(id);
  } catch {
    // A throwing getter has no usable key.
  }
  return undefined;
}

/**
 * A message-shaped payload that is a recall: requestOldMessages (catch-up and the liveness probe)
 * returns one with msgType `chat.undo` and the same data as the `undo` listener event (S2-20
 * acceptance, B8). Processed as an undo on every path, never stored as a message.
 */
function isUndoPayload(payload: unknown): boolean {
  try {
    if (typeof payload !== 'object' || payload === null) return false;
    const data: unknown = (payload as { data?: unknown }).data;
    if (typeof data !== 'object' || data === null) return false;
    return (data as { msgType?: unknown }).msgType === 'chat.undo';
  } catch {
    return false; // a throwing getter: left to the message normalizer, which rejects it
  }
}

/** Hash only the serialized payload, never receive time; unrepresentable inputs are not deduped. */
function rejectedKey(payload: unknown): string | undefined {
  const id = messageKey(payload);
  if (id === undefined) return undefined;
  try {
    return id + ':' + createHash('sha256').update(toJson(payload)).digest('hex');
  } catch {
    return undefined;
  }
}

function iso(value: unknown): string | undefined {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return !Number.isNaN(ms) && new Date(ms).toISOString() === value ? value : undefined;
}

/** How a stored raw envelope is processed again; anything unexpected is `malformed`. */
export function replayMode(value: unknown): [RawEnvelope, Mode] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return [{ listener: 'message', payload: value }, 'malformed'];
  }
  const envelope = value as RawEnvelope;
  const { listener, invalid } = envelope;
  if (listener === 'undo') return [envelope, 'undo'];
  if (isAuxiliary(listener)) return [envelope, 'raw_only'];
  const message = listener === 'message' || listener === 'old_messages';
  return [envelope, message && invalid === undefined ? 'message' : 'malformed'];
}

/**
 * Copied on arrival and masked HERE, before any raw append (S11-04a, ADR 0002 §3). Uncloneable: a
 * redacted copy of the original (the writer dead-letters it); if that fails, a marker.
 */
function snapshot<T>(value: T): T {
  try {
    return redactPortalCodes(structuredClone(value));
  } catch {
    try {
      return redactPortalCodes(value);
    } catch {
      return { redactionFailed: true } as T;
    }
  }
}

/** Observed at once: ignoring the result never raises unhandledRejection; awaiting still rejects. */
function observed<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

export class Ingress {
  private readonly o: Required<IngressOptions>;
  private readonly recent = new Set<string>();
  private readonly rejected = new Set<string>();
  private readonly rejectionKeys = new Map<number, string>();
  private readonly queue: Command[] = [];
  private failure: { error: unknown } | null = null;
  private pumping = false;
  private seq = 0; // last entry issued
  private through = 0; // every entry ≤ through is terminal (durable-through watermark)
  private readonly ranges: [number, number][] = []; // terminal beyond a gap: sorted, disjoint
  private readonly waiters = new Map<number, Waiter>(); // message/undo/auxiliary calls by seq
  private readonly barriers: (Waiter & { upTo: number })[] = [];
  private outputs = 0; // issued outputs not yet settled
  private deferredWaiters = 0; // enriched outputs waiting for a window slot (counted as held commands)
  private readonly wake: (() => void)[] = []; // producers waiting for a window slot
  private readonly stall: StallTimer;

  constructor(options: IngressOptions) {
    const o = options; // an explicit `undefined` takes the default too
    this.o = {
      ...o,
      recentIds: positiveInt('recentIds', o.recentIds ?? DEFAULT_RECENT_IDS),
      onError: o.onError ?? (() => undefined),
      maxCommands: positiveInt('maxCommands', o.maxCommands ?? DEFAULT_MAX_COMMANDS),
      outputWindow: positiveInt('outputWindow', o.outputWindow ?? DEFAULT_OUTPUT_WINDOW),
      stallTimeoutMs: positiveInt(
        'stallTimeoutMs',
        o.stallTimeoutMs ?? o.writer.maxStallMs + STALL_MARGIN_MS,
      ),
      clock: o.clock ?? (() => performance.now()),
      timer:
        o.timer ??
        ((fire, ms) => {
          const handle = setTimeout(fire, ms);
          handle.unref();
          return () => clearTimeout(handle);
        }),
      now: o.now ?? (() => new Date()),
      normalizeMessage: o.normalizeMessage ?? normalizeMessage,
      normalizeUndo: o.normalizeUndo ?? normalizeUndo,
      enrichMessage: o.enrichMessage ?? ((): undefined => undefined),
    };
    if (this.o.stallTimeoutMs <= o.writer.maxStallMs) {
      throw new RangeError('Ingress: stallTimeoutMs must exceed writer.maxStallMs');
    }
    this.stall = new StallTimer({
      ...this.o,
      ms: this.o.stallTimeoutMs,
      busy: () => this.queue.length > 0 || this.outputs > 0,
      onStall: () => this.fail(new IngressError('ingest_stalled')),
      onError: (err) => this.fail(err),
    });
  }

  /** Commands waiting in the FIFO (inputs, notifications, barriers not yet run). */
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
   * An AUXILIARY_EVENTS listener event with all its arguments (e.g. `old_reactions`' isGroup in
   * `rest`): preserved raw, completed `raw_only` once durable.
   */
  auxiliary(listener: AuxiliaryEvent, payload: unknown, ...rest: unknown[]): Promise<void> {
    if (!isAuxiliary(listener)) {
      return observed(Promise.reject(new IngressError('unknown_listener')));
    }
    const args = rest.length > 0 ? { rest: snapshot(rest) } : {};
    return this.raw({ listener, payload: snapshot(payload), ...args }, 'raw_only');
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
    const flag = mode === 'malformed' ? { invalid: true as const } : {};
    let i = 0;
    return this.enqueue(async (self, at) => {
      if (i >= items.length) return this.barrier(self);
      const payload: unknown = items[i++];
      const key = mode === 'message' ? messageKey(payload) : undefined;
      if (key !== undefined && this.recent.has(key)) {
        this.remember(this.recent, key);
        return false;
      }
      const rejected = mode === 'message' ? rejectedKey(payload) : undefined;
      if (rejected !== undefined && this.rejected.has(rejected)) {
        this.remember(this.rejected, rejected);
        return false;
      }
      await this.ingest({ listener: 'old_messages', threadType: type, payload, ...flag }, mode, at);
      return false;
    });
  }

  /**
   * The live path for raw entry `raw` already in the stream, `envelope` its stored payload (unknown
   * → `schema_mismatch`), at its stored ISO `receivedAt` (else `fallback`, else now). Like `message`.
   */
  replay(raw: StreamEntryRef, envelope: unknown, fallback?: string): Promise<void> {
    const [stored, mode] = replayMode(envelope);
    const time = iso(stored.receivedAt) ?? iso(fallback); // exact toISOString form only
    return this.enqueue(async (self, at) => {
      await this.ingest(stored, mode, time ?? at, self, raw);
      return true;
    });
  }

  /**
   * Resolves once `begin` ran, after every earlier input's raw step: the adapter awaits it before
   * the SDK call (a rejection means do not send). The other notifications and `sweep` resolve once
   * they ran and the held echoes they released were issued (acked like any output).
   */
  sendStarted(send: PendingSend): Promise<void> {
    return this.notify(SEND, send, (copy) => this.o.correlator.begin(copy));
  }

  sendCompleted(send: PendingSend, ids: SentIds): Promise<void> {
    const sent = SENT_IDS.safeParse(ids);
    if (!sent.success) return observed(Promise.reject(new IngressError('invalid_send')));
    return this.notify(SEND, send, (copy) => this.o.correlator.complete(copy, sent.data));
  }

  sendFailed(send: Pick<PendingSend, 'channelAccountId' | 'externalMessageId'>): Promise<void> {
    return this.notify(SEND_ID, send, (copy) => this.o.correlator.fail(copy));
  }

  /** Run periodically: emits held self messages that can no longer wait. */
  sweep(): Promise<void> {
    return this.control(() => this.o.correlator.sweep());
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
   * A malformed send (`invalid_send`) or one of another account (`scope_mismatch`) is an adapter bug:
   * that call rejects (do not send), not sticky, and never reaches the correlator. The account id is
   * replaced by the trusted scope's form, so the correlator's case-sensitive keys match the echo.
   */
  private notify<S extends { channelAccountId: string }>(
    schema: z.ZodType<S>,
    send: unknown,
    step: (copy: S) => Correlated<EntryContext>[] | void,
  ): Promise<void> {
    const parsed = schema.safeParse(send);
    const own = this.o.scope.channelAccountId;
    let refused: IngressError | null = null;
    if (!parsed.success) refused = new IngressError('invalid_send');
    else if (parsed.data.channelAccountId.toLowerCase() !== own.toLowerCase()) {
      refused = new IngressError('scope_mismatch');
    }
    if (refused || !parsed.success) return observed(Promise.reject(refused));
    const copy = { ...parsed.data, channelAccountId: own };
    return this.control(() => step(copy));
  }

  private control(step: () => Correlated<EntryContext>[] | void): Promise<void> {
    return this.enqueue(async (self) => {
      await this.emit(step() ?? []);
      self.resolve();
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
        const held = this.queue.length + this.barriers.length + this.deferredWaiters;
        if (held >= this.o.maxCommands) throw new IngressError('ingest_overloaded');
        at = this.o.now().toISOString();
      } catch (err) {
        this.fail(err);
        return reject(this.failure!.error);
      }
      this.queue.push({ next: (self) => next(self, at), resolve, reject });
      if (!this.stall.armed) this.stall.mark(); // starts the bound; a throwing clock fails all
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
        this.stall.mark();
      }
    } catch (err) {
      this.fail(err);
    } finally {
      this.pumping = false;
      this.idle();
    }
  }

  /** Raw first: durable before the normalizer or the correlator (`stored`: replay, already is). */
  private async ingest(
    envelope: RawEnvelope,
    mode: Mode,
    at: string,
    self?: Waiter,
    stored?: StreamEntryRef,
  ) {
    const { writer, scope } = this.o;
    const kind: Mode = mode === 'message' && isUndoPayload(envelope.payload) ? 'undo' : mode;
    const append = () => writer.appendRaw({ ...envelope, receivedAt: at });
    const raw = stored ?? (await (await this.admit(append)).written);
    if (this.failure) return;
    const ctx: EntryContext = { raw, seq: ++this.seq };
    if (self) this.waiters.set(ctx.seq, self);
    if (raw.deadLetter) return this.finish(ctx, 'dead_letter'); // never interpreted
    if (kind === 'raw_only') return this.finish(ctx, 'raw_only');
    if (kind === 'malformed') return this.rejection(ctx, { ok: false, reason: 'schema_mismatch' });
    if (kind === 'undo') {
      const u = this.normalize(() => this.o.normalizeUndo(scope, envelope.payload, at));
      if (!u.ok) return this.rejectedInput(ctx, envelope, u, stored);
      // Every later probe returns the recall again as a `chat.undo` history item (live or history
      // copy alike, same msgId): remembered like a message, so it is not emitted again.
      if (!stored) {
        const key = messageKey(envelope.payload);
        if (key !== undefined) this.remember(this.recent, key);
      }
      return this.output(ctx, () => writer.appendEvent(u.event, raw));
    }
    // S3-15a (brainstorm §3.1): live only from the `message` listener; a replayed stored `message`
    // raw stays live (the processor's 120 s age gate drops old ones).
    const delivery = envelope.listener === 'message' ? 'live' : 'history';
    const r = this.normalize(() => this.o.normalizeMessage(scope, envelope.payload, at, delivery));
    if (!r.ok) return this.rejectedInput(ctx, envelope, r, stored);
    await this.emit(this.o.correlator.accept(r.event, ctx));
    // Remember only normalized, accepted messages with durable new raws.
    // The first copy stays until every group acked it.
    // A restart forgets this bounded cache; the core deduplicates that repeated batch.
    if (kind === 'message' && !stored) {
      const key = messageKey(envelope.payload);
      if (key !== undefined) {
        this.remember(this.recent, key);
      }
    }
  }

  /** A new raw's rejection is cached (by payload hash) once durable: an identical copy is skipped. */
  private rejectedInput(
    ctx: EntryContext,
    envelope: RawEnvelope,
    r: Extract<NormalizeResult<unknown>, { ok: false }>,
    stored?: StreamEntryRef,
  ) {
    const key = !stored ? rejectedKey(envelope.payload) : undefined;
    if (key !== undefined) this.rejectionKeys.set(ctx.seq, key);
    return this.rejection(ctx, r);
  }

  private remember(set: Set<string>, key: string): void {
    set.delete(key);
    set.add(key);
    if (set.size > this.o.recentIds) set.delete(set.values().next().value!);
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
      let enriching: Promise<InboundMessage> | undefined;
      try {
        enriching = this.o.enrichMessage(message);
      } catch {
        enriching = undefined;
      }
      if (enriching)
        void this.deferredOutput(context, message, enriching).catch((err) => this.fail(err));
      else await this.output(context, () => this.o.writer.appendEvent(message, context.raw));
    }
  }

  /** Issues an entry's terminal append once a window slot is free; does not await durability. */
  private async output(
    ctx: EntryContext,
    append: () => Promise<StreamEntryRef | RejectionRef>,
  ): Promise<void> {
    while (this.outputs >= this.o.outputWindow && !this.failure) {
      await new Promise<void>((resolve) => this.wake.push(resolve));
    }
    if (this.failure) return;
    const { written } = await this.admit(append);
    this.outputs++;
    this.finishWhenWritten(ctx, written);
  }

  /** Enriches off the pump (window slot reserved, so memory and stall accounting stay bounded). */
  private async deferredOutput(
    ctx: EntryContext,
    message: InboundMessage,
    enriching: Promise<InboundMessage>,
  ): Promise<void> {
    this.deferredWaiters++;
    try {
      while (this.outputs >= this.o.outputWindow && !this.failure) {
        await new Promise<void>((resolve) => this.wake.push(resolve));
      }
    } finally {
      this.deferredWaiters--;
    }
    if (this.failure) return;
    this.outputs++;
    void (async () => {
      let final = message;
      try {
        final = await enriching;
      } catch {
        // An enrichment failure only loses the optional field: the original event still goes in.
      }
      if (this.failure) {
        this.settled();
        return;
      }
      try {
        const { written } = await this.admit(() => this.o.writer.appendEvent(final, ctx.raw));
        this.finishWhenWritten(ctx, written);
      } catch (err) {
        this.settled();
        this.fail(err);
      }
    })();
  }

  private finishWhenWritten(
    ctx: EntryContext,
    written: Promise<StreamEntryRef | RejectionRef>,
  ): void {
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
  private async admit<T>(append: () => Promise<T>) {
    const admission = await this.o.writer.admit(() =>
      this.failure ? Promise.reject(this.failure.error) : append(),
    );
    this.stall.mark(); // progress: a granted admission, then its durable write
    void admission.written.then(
      () => this.stall.mark(),
      () => undefined,
    );
    return admission;
  }

  private settled(): void {
    this.outputs--;
    for (const wake of this.wake.splice(0)) wake();
    this.idle();
  }

  /** Nothing queued or in flight: no stall timer stays pending. */
  private idle(): void {
    if (this.queue.length === 0 && this.outputs === 0) this.stall.stop();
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
    const key = this.rejectionKeys.get(ctx.seq);
    this.rejectionKeys.delete(ctx.seq);
    if (key !== undefined && (outcome === 'rejected' || outcome === 'dead_letter')) {
      this.remember(this.rejected, key); // both raw and rejection are durable now
    }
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
    this.stall.stop();
    const pending = [...this.queue.splice(0), ...this.waiters.values(), ...this.barriers.splice(0)];
    this.waiters.clear();
    this.rejectionKeys.clear();
    for (const w of pending) w.reject(error);
    for (const wake of this.wake.splice(0)) wake();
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
