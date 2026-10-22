// Echo correlation (invariant 5, spike item 5). Zalo echoes our sends, sometimes BEFORE sendMessage
// returns its msgId, so a self message is ours only when its id equals what one of our sends
// returned (`staff`/`campaign` + our externalMessageId), else `other_device` with a null id.
//
// This is the gateway FAST PATH only (owner decision 1(a), 20/10). The durable correlation in the
// core (S0-10g: unique (channel_account_id, zalo_msg_id), both arrival orders, merging a provisional
// `other_device` row into the send row) is AUTHORITATIVE: an `other_device` emitted here is
// provisional (gateway restart, TTL, catch-up replays, ambiguous send errors) and the core may
// upgrade it; the core never downgrades a matched staff/campaign row. Likewise this correlator
// never emits a self message as `other_device` while it can still be matched (drain and overflow
// try `match` first).
//
// Pure and timer-free: a MONOTONIC clock is injected (default `performance.now`), so a wall-clock
// step (NTP) never expires or freezes entries; the caller runs `sweep()`. Keys include the account
// and the thread type. Invariant 4: held messages live only in memory, so the caller acks the
// durable raw-stream entry of a self message only after this correlator has EMITTED it, and calls
// `drain()` before a planned shutdown.
//
// Opaque context (S0-10g6b): `new EchoCorrelator<C>()` takes a caller context with each accepted
// message (e.g. its raw-stream ref) and returns it with that message, exactly once, whatever path
// emits it (matched, unmatched, held, timeout, overflow, drain). The context rides beside the
// message in an envelope: it is never matched on, never copied into the message, and the caller
// needs no identity-keyed lookup (duplicate ids keep their own contexts). Default
// `EchoCorrelator` callers pass no context and keep receiving bare messages.
import type { InboundMessage, SendCommand, SendResult } from '@spamkt/shared';

/** The send being correlated: the shared command's identity (pass the SendCommand itself). */
export type PendingSend = Pick<
  SendCommand,
  'channelAccountId' | 'externalMessageId' | 'origin' | 'threadType' | 'threadId'
>;

/** The ids a `sent` result carries; either may be null (zca can succeed without `msgId`). */
export type SentIds = Partial<
  Pick<Extract<SendResult, { status: 'sent' }>, 'externalEventId' | 'cliMsgId'>
>;

export interface EchoCorrelatorOptions {
  /** Monotonic milliseconds (never wall time). Defaults to `performance.now()`. */
  monotonicNow?: () => number;
  /** The caller's SDK send timeout: an in-flight send is forgotten only after it. */
  sendTimeoutMs?: number;
  /**
   * Max wait of a held self message, even while sends to its thread keep starting. Must be at least
   * `sendTimeoutMs` so the echo of one slow send is still matched; smaller values are raised to it.
   */
  holdMs?: number;
  /** How long a returned msgId is remembered for an echo that arrives after the result. */
  sentTtlMs?: number;
  /** Upper bound for each internal table (in-flight sends, returned ids, held messages). */
  maxEntries?: number;
}

/** Well past the spike's 3-second hold; the adapter's send timeout must not exceed it. */
export const DEFAULT_SEND_TIMEOUT_MS = 90_000;
export const DEFAULT_HOLD_MS = 120_000;
export const DEFAULT_SENT_TTL_MS = 10 * 60_000;
export const DEFAULT_MAX_ENTRIES = 1_000;

/** `peer`: the other key stored for the same send (msgId ↔ cliMsgId); the first match consumes it. */
type Sent = { externalMessageId: string; origin: PendingSend['origin']; at: number; peer?: string };
/** An emitted message with the context its caller passed to `accept`. */
export type Correlated<C> = { message: InboundMessage; context: C };
/** What each method emits: bare messages for the default (context-free) correlator. */
export type Emitted<C> = [C] extends [undefined] ? InboundMessage : Correlated<C>;
/** The context argument of `accept`: absent for the default correlator, required otherwise. */
type ContextArg<C> = [C] extends [undefined] ? [] : [context: C];
/** `context` is absent (not undefined) when the caller passed none: that entry emits bare. */
type Entry<C> = { message: InboundMessage; context?: C };
type Held<C> = { entry: Entry<C>; at: number };
type Thread = Pick<PendingSend, 'channelAccountId' | 'threadType' | 'threadId'>;

// msgId and cliMsgId are separate id spaces: a kind tag keeps them from matching each other.
const key = (channelAccountId: string, id: string, kind: 'send' | 'msg' | 'cli' = 'send') =>
  `${channelAccountId}\u0000${kind}\u0000${id}`;

/** A user and a group with the same id are distinct threads. */
const threadKey = (t: Thread) => `${t.channelAccountId}\u0000${t.threadType}\u0000${t.threadId}`;

const cliKey = (t: Thread, cliMsgId: string) =>
  key(t.channelAccountId, `${t.threadType}\u0000${t.threadId}\u0000${cliMsgId}`, 'cli');

/** Only the identity fields, never text, quote or other tenant content (owner 3(a)(v)). */
const identity = (s: PendingSend): PendingSend => ({
  channelAccountId: s.channelAccountId,
  externalMessageId: s.externalMessageId,
  origin: s.origin,
  threadType: s.threadType,
  threadId: s.threadId,
});

/** NaN, 0, negative, fractional or Infinity would hold messages forever or match nothing. */
function positiveInt(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`EchoCorrelator: ${name} must be a finite positive integer`);
  }
  return value;
}

/** Maps iterate in insertion order, so the first keys are the oldest. */
function trim<V>(map: Map<string, V>, max: number): void {
  for (const k of map.keys()) {
    if (map.size <= max) return;
    map.delete(k);
  }
}

export class EchoCorrelator<C = undefined> {
  private readonly now: () => number;
  private readonly sendTimeoutMs: number;
  private readonly holdMs: number;
  private readonly sentTtlMs: number;
  private readonly maxEntries: number;
  /** account + externalMessageId → send started, msgId not returned yet. */
  private readonly inFlight = new Map<string, PendingSend & { at: number }>();
  /** account + msgId (and account + thread + cliMsgId, used once) → the send it belongs to. */
  private readonly sent = new Map<string, Sent>();
  /** Self messages that arrived while a send to the same account and thread was in flight. */
  private held: Held<C>[] = [];

  constructor(options: EchoCorrelatorOptions = {}) {
    this.now = options.monotonicNow ?? (() => performance.now());
    this.sendTimeoutMs = positiveInt(
      'sendTimeoutMs',
      options.sendTimeoutMs,
      DEFAULT_SEND_TIMEOUT_MS,
    );
    const holdMs = positiveInt('holdMs', options.holdMs, DEFAULT_HOLD_MS);
    this.holdMs = Math.max(holdMs, this.sendTimeoutMs);
    this.sentTtlMs = positiveInt('sentTtlMs', options.sentTtlMs, DEFAULT_SENT_TTL_MS);
    this.maxEntries = positiveInt('maxEntries', options.maxEntries, DEFAULT_MAX_ENTRIES);
  }

  /** Call right before handing the command to the SDK. */
  begin(send: PendingSend): void {
    const k = key(send.channelAccountId, send.externalMessageId);
    this.inFlight.delete(k);
    this.inFlight.set(k, { ...identity(send), at: this.now() });
    trim(this.inFlight, this.maxEntries);
  }

  /**
   * The send returned its ids. Returns held messages that can now be emitted (matched or not).
   * Thread and origin come from the entry recorded at `begin`; `send` is only a fallback once that
   * entry expired (owner 3(a)(iv)).
   */
  complete(send: PendingSend, ids: SentIds): Emitted<C>[] {
    const k0 = key(send.channelAccountId, send.externalMessageId);
    const pending = this.inFlight.get(k0) ?? identity(send);
    this.inFlight.delete(k0);
    const { channelAccountId: acc, externalMessageId, origin } = pending;
    // Both keys are kept (owner 3(a)(iii)): cliMsgId, a client timestamp scoped to the thread, still
    // matches an echo whose msgId differs from the returned one. The first match consumes the peer.
    const msgK = ids.externalEventId ? key(acc, ids.externalEventId, 'msg') : null;
    const cliK = ids.cliMsgId ? cliKey(pending, ids.cliMsgId) : null;
    const at = this.now();
    for (const [k, peer] of [
      [msgK, cliK],
      [cliK, msgK],
    ] as const) {
      if (!k) continue;
      this.sent.delete(k);
      this.sent.set(k, { externalMessageId, origin, at, ...(peer ? { peer } : {}) });
    }
    trim(this.sent, this.maxEntries);
    return this.sweep();
  }

  /**
   * The send failed: nothing it could have echoed is pending any more. After an ambiguous error
   * (`unknown`, e.g. a timeout) a real echo is emitted as provisional `other_device`; the core
   * reconciles it at catch-up and never re-sends (S0-10g).
   */
  fail(send: Pick<PendingSend, 'channelAccountId' | 'externalMessageId'>): Emitted<C>[] {
    this.inFlight.delete(key(send.channelAccountId, send.externalMessageId));
    return this.sweep();
  }

  /**
   * Inbound messages pass through. A self message is matched against returned ids, held while a
   * send to its thread is in flight, otherwise emitted as `other_device`. Returns every ready
   * message in order; a held one comes back later from `complete`, `fail`, `sweep` or `drain`.
   * Self messages of one thread come out in arrival order: a later one waits behind a held one.
   * `context` (typed correlators only) comes back with this message, never with another.
   */
  accept(message: InboundMessage, ...context: ContextArg<C>): Emitted<C>[] {
    const entry: Entry<C> = context.length > 0 ? { message, context: context[0] } : { message };
    const ready = this.expire();
    if (message.direction !== 'outbound') return this.out([...ready, entry]);
    const queued = this.held.some((item) => threadKey(item.entry.message) === threadKey(message));
    const match = queued ? null : this.match(message);
    if (match) return this.out([...ready, { ...entry, message: match }]);
    if (queued || this.hasInFlight(message)) {
      this.held.push({ entry, at: this.now() });
      if (this.held.length > this.maxEntries) {
        // Never dropped: the oldest held message is emitted now, matched if it can be.
        const oldest = this.held.shift();
        if (oldest) ready.push(this.emit(oldest.entry));
      }
      return this.out(ready);
    }
    return this.out([...ready, { ...entry, message: this.resolve(message) }]);
  }

  /** Expires stale entries and emits held messages that can no longer wait. */
  sweep(): Emitted<C>[] {
    return this.out(this.expire());
  }

  private expire(): Entry<C>[] {
    const now = this.now();
    for (const [k, send] of this.inFlight) {
      if (now - send.at >= this.sendTimeoutMs) this.inFlight.delete(k);
    }
    for (const [k, sent] of this.sent) {
      if (now - sent.at >= this.sentTtlMs) this.sent.delete(k);
    }

    const ready: Entry<C>[] = [];
    const still: Held<C>[] = [];
    for (const item of this.held) {
      const { message } = item.entry;
      // Behind a message of its thread that still waits: keep arrival order.
      const blocked = still.some((s) => threadKey(s.entry.message) === threadKey(message));
      const match = blocked ? null : this.match(message);
      if (blocked) {
        still.push(item);
      } else if (match) {
        ready.push({ ...item.entry, message: match });
      } else if (now - item.at >= this.holdMs || !this.hasInFlight(message)) {
        ready.push({ ...item.entry, message: this.resolve(message) });
      } else {
        still.push(item);
      }
    }
    this.held = still;
    return ready;
  }

  /** Emits every held message in order, e.g. before shutdown, so none is lost; matched if it can. */
  drain(): Emitted<C>[] {
    const out = this.held.map((item) => this.emit(item.entry));
    this.held = [];
    return this.out(out);
  }

  /** Held self messages, for health metrics. */
  get heldCount(): number {
    return this.held.length;
  }

  private emit(entry: Entry<C>): Entry<C> {
    return { ...entry, message: this.match(entry.message) ?? this.resolve(entry.message) };
  }

  /** Entries accepted with a context keep their envelope; context-free ones emit bare messages. */
  private out(entries: Entry<C>[]): Emitted<C>[] {
    return entries.map((e) => ('context' in e ? e : e.message) as Emitted<C>);
  }

  private match(message: InboundMessage): InboundMessage | null {
    const { channelAccountId: acc, externalEventId, cliMsgId } = message;
    const msgKey = key(acc, externalEventId, 'msg');
    const cli = cliMsgId ? cliKey(message, cliMsgId) : null;
    const byMsg = this.sent.get(msgKey);
    const byCli = !byMsg && cli ? this.sent.get(cli) : undefined;
    const sent = byMsg ?? byCli;
    if (!sent) return null;
    // One send, one echo: the peer key is consumed, a second message with it is not ours. The
    // matched msgId stays ours (catch-up replays).
    if (sent.peer && this.sent.get(sent.peer)?.externalMessageId === sent.externalMessageId) {
      this.sent.delete(sent.peer);
    }
    if (byCli && cli) this.sent.delete(cli);
    this.sent.set(msgKey, {
      externalMessageId: sent.externalMessageId,
      origin: sent.origin,
      at: sent.at,
    });
    const { origin, externalMessageId } = sent;
    return { ...message, direction: 'outbound', origin, externalMessageId };
  }

  /** Unmatched self message: typed on another device of the spa (never `customer`); provisional. */
  private resolve(message: InboundMessage): InboundMessage {
    return { ...message, direction: 'outbound', origin: 'other_device', externalMessageId: null };
  }

  private hasInFlight(message: InboundMessage): boolean {
    const thread = threadKey(message);
    for (const send of this.inFlight.values()) {
      if (threadKey(send) === thread) return true;
    }
    return false;
  }
}
