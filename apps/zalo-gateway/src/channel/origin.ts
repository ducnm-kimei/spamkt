// Echo correlation (invariant 5, spike item 5). Zalo echoes our sends, sometimes BEFORE sendMessage
// returns its msgId, so a self message is ours only when its id equals what one of our sends
// returned (`staff`/`campaign` + our externalMessageId), else `other_device` with a null id.
// Pure and timer-free: the clock is injected, the caller runs `sweep()`. Keys include the account.
// Invariant 4: held messages live only in memory. The caller acks the durable raw-stream entry of a
// self message only after this correlator has EMITTED it (not when `accept` returns), and calls
// `drain()` before a planned shutdown.
import type { InboundMessage, MessageOrigin } from '@spamkt/shared';

export type SendOrigin = Extract<MessageOrigin, 'staff' | 'campaign'>;

export interface PendingSend {
  channelAccountId: string;
  /** The thread the send goes to: an echo only appears there. */
  threadId: string;
  /** Our id for the outgoing message (the `messages` row created before queueing). */
  externalMessageId: string;
  origin: SendOrigin;
}

export type SentIds = { msgId?: string | null; cliMsgId?: string | null };

export interface EchoCorrelatorOptions {
  now: () => number; // epoch milliseconds
  /** How long a self message waits for an in-flight send to return; also the max send duration. */
  holdMs?: number;
  /** How long a returned msgId is remembered for an echo that arrives after the result. */
  sentTtlMs?: number;
  /** Upper bound for each internal table (in-flight sends, returned ids, held messages). */
  maxEntries?: number;
}

/** Well past the spike's 3-second hold: a slow send must still be matched. */
export const DEFAULT_HOLD_MS = 60_000;
export const DEFAULT_SENT_TTL_MS = 10 * 60_000;
export const DEFAULT_MAX_ENTRIES = 1_000;

type Sent = { externalMessageId: string; origin: SendOrigin; at: number };
type Held = { message: InboundMessage; at: number };

// msgId and cliMsgId are separate id spaces: a kind tag keeps them from matching each other.
const key = (channelAccountId: string, id: string, kind: 'send' | 'msg' | 'cli' = 'send') =>
  `${channelAccountId}\u0000${kind}\u0000${id}`;

const sameThread = (a: InboundMessage, b: InboundMessage) =>
  a.channelAccountId === b.channelAccountId && a.threadId === b.threadId;

/** Maps iterate in insertion order, so the first keys are the oldest. */
function trim<V>(map: Map<string, V>, max: number): void {
  for (const k of map.keys()) {
    if (map.size <= max) return;
    map.delete(k);
  }
}

export class EchoCorrelator {
  private readonly now: () => number;
  private readonly holdMs: number;
  private readonly sentTtlMs: number;
  private readonly maxEntries: number;
  /** account + externalMessageId → send started, msgId not returned yet. */
  private readonly inFlight = new Map<string, PendingSend & { at: number }>();
  /** account + msgId (and account + thread + cliMsgId, used once) → the send it belongs to. */
  private readonly sent = new Map<string, Sent>();
  /** Self messages that arrived while a send to the same account and thread was in flight. */
  private held: Held[] = [];

  constructor({ now, holdMs, sentTtlMs, maxEntries }: EchoCorrelatorOptions) {
    this.now = now;
    this.holdMs = holdMs ?? DEFAULT_HOLD_MS;
    this.sentTtlMs = sentTtlMs ?? DEFAULT_SENT_TTL_MS;
    this.maxEntries = maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  /** Call right before handing the command to the SDK. */
  begin(send: PendingSend): void {
    const k = key(send.channelAccountId, send.externalMessageId);
    this.inFlight.delete(k);
    this.inFlight.set(k, { ...send, at: this.now() });
    trim(this.inFlight, this.maxEntries);
  }

  /** The send returned its ids. Returns held messages that can now be emitted (matched or not). */
  complete(send: PendingSend, ids: SentIds): InboundMessage[] {
    const { channelAccountId: acc, externalMessageId, origin } = send;
    this.inFlight.delete(key(acc, externalMessageId));
    // cliMsgId is a client timestamp (Date.now()): only a fallback when no msgId was returned, scoped
    // to the thread and consumed by its first match (see `match`).
    const k = ids.msgId
      ? key(acc, ids.msgId, 'msg')
      : ids.cliMsgId && key(acc, `${send.threadId}\u0000${ids.cliMsgId}`, 'cli');
    if (k) {
      this.sent.delete(k);
      this.sent.set(k, { externalMessageId, origin, at: this.now() });
    }
    trim(this.sent, this.maxEntries);
    return this.sweep();
  }

  /** The send failed: nothing it could have echoed is pending any more. */
  fail(send: Pick<PendingSend, 'channelAccountId' | 'externalMessageId'>): InboundMessage[] {
    this.inFlight.delete(key(send.channelAccountId, send.externalMessageId));
    return this.sweep();
  }

  /**
   * Inbound messages pass through. A self message is matched against returned ids, held while a
   * send to its thread is in flight, otherwise emitted as `other_device`. Returns every ready
   * message in order; a held one comes back later from `complete`, `fail`, `sweep` or `drain`.
   * Self messages of one thread come out in arrival order: a later one waits behind a held one.
   */
  accept(message: InboundMessage): InboundMessage[] {
    const ready = this.sweep();
    if (message.direction !== 'outbound') return [...ready, message];
    const queued = this.held.some((item) => sameThread(item.message, message));
    const match = queued ? null : this.match(message);
    if (match) return [...ready, match];
    if (queued || this.hasInFlight(message)) {
      this.held.push({ message, at: this.now() });
      if (this.held.length > this.maxEntries) {
        // Never dropped: the oldest held message is emitted unmatched instead.
        const oldest = this.held.shift();
        if (oldest) ready.push(this.resolve(oldest.message));
      }
      return ready;
    }
    return [...ready, this.resolve(message)];
  }

  /** Expires stale entries and emits held messages that can no longer wait. */
  sweep(): InboundMessage[] {
    const now = this.now();
    for (const [k, send] of this.inFlight) {
      if (now - send.at >= this.holdMs) this.inFlight.delete(k);
    }
    for (const [k, sent] of this.sent) {
      if (now - sent.at >= this.sentTtlMs) this.sent.delete(k);
    }

    const ready: InboundMessage[] = [];
    const still: Held[] = [];
    for (const item of this.held) {
      // Behind a message of its thread that still waits: keep arrival order.
      const blocked = still.some((s) => sameThread(s.message, item.message));
      const match = blocked ? null : this.match(item.message);
      if (blocked) {
        still.push(item);
      } else if (match) {
        ready.push(match);
      } else if (now - item.at >= this.holdMs || !this.hasInFlight(item.message)) {
        ready.push(this.resolve(item.message));
      } else {
        still.push(item);
      }
    }
    this.held = still;
    return ready;
  }

  /** Emits every held message unmatched, e.g. before shutdown, so none is lost. */
  drain(): InboundMessage[] {
    const out = this.held.map((item) => this.resolve(item.message));
    this.held = [];
    return out;
  }

  /** Held self messages, for health metrics. */
  get heldCount(): number {
    return this.held.length;
  }

  private match(message: InboundMessage): InboundMessage | null {
    const { channelAccountId: acc, externalEventId, cliMsgId, threadId } = message;
    const msgKey = key(acc, externalEventId, 'msg');
    const cliKey = cliMsgId ? key(acc, `${threadId}\u0000${cliMsgId}`, 'cli') : null;
    let sent = this.sent.get(msgKey);
    const byCli = !sent && cliKey ? this.sent.get(cliKey) : undefined;
    if (byCli && cliKey) {
      // Consumed: a second message with this cliMsgId is not ours; this msgId stays ours (replays).
      this.sent.delete(cliKey);
      this.sent.set(msgKey, byCli);
      sent = byCli;
    }
    if (!sent) return null;
    const { origin, externalMessageId } = sent;
    return { ...message, direction: 'outbound', origin, externalMessageId };
  }

  /** Unmatched self message: typed on another device of the spa (never `customer`). */
  private resolve(message: InboundMessage): InboundMessage {
    return { ...message, direction: 'outbound', origin: 'other_device', externalMessageId: null };
  }

  private hasInFlight({ channelAccountId, threadId }: InboundMessage): boolean {
    for (const send of this.inFlight.values()) {
      if (send.channelAccountId === channelAccountId && send.threadId === threadId) return true;
    }
    return false;
  }
}
