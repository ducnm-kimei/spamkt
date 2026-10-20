// Account-scoped echo correlation (CLAUDE.md invariant 5, zalo-channel skill, spike item 5).
// Zalo echoes our own sends back as self messages, sometimes BEFORE sendMessage returns its msgId.
// So origin is never inferred from arrival order or msgType: a self message is ours only when its
// msgId (or cliMsgId) equals what one of our sends returned. A matched echo gets `staff`/`campaign`
// together with our externalMessageId; an unmatched one is `other_device` with a null id (the
// pairing `inboundMessageSchema` enforces). Pure and timer-free: the clock is injected and the
// caller runs `sweep()`. Every key includes `channelAccountId`, so ids never meet across accounts.
import type { InboundMessage, MessageOrigin } from '@spamkt/shared';

export type SendOrigin = Extract<MessageOrigin, 'staff' | 'campaign'>;

export interface PendingSend {
  channelAccountId: string;
  /** Our id for the outgoing message (the `messages` row created before queueing). */
  externalMessageId: string;
  origin: SendOrigin;
}

export type SentIds = { msgId: string; cliMsgId?: string | null };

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

function idKeys(channelAccountId: string, msgId: string, cliMsgId?: string | null): string[] {
  const keys = [key(channelAccountId, msgId, 'msg')];
  if (cliMsgId) keys.push(key(channelAccountId, cliMsgId, 'cli'));
  return keys;
}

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
  /** account + msgId (and account + cliMsgId) → the send it belongs to. */
  private readonly sent = new Map<string, Sent>();
  /** Self messages that arrived while a send of the same account was in flight. */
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
    const { channelAccountId, externalMessageId, origin } = send;
    this.inFlight.delete(key(channelAccountId, externalMessageId));
    const entry: Sent = { externalMessageId, origin, at: this.now() };
    for (const k of idKeys(channelAccountId, ids.msgId, ids.cliMsgId)) {
      this.sent.delete(k);
      this.sent.set(k, entry);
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
   * Classifies one normalized message. Inbound messages pass through unchanged. A self message is
   * matched against returned ids, held while a send of its account is in flight, otherwise emitted
   * as `other_device`. Returns every message that is ready, in order; a held one comes back later
   * from `complete`, `fail` or `sweep`.
   */
  accept(message: InboundMessage): InboundMessage[] {
    const ready = this.sweep();
    if (message.direction !== 'outbound') return [...ready, message];
    const match = this.match(message);
    if (match) return [...ready, match];
    if (this.hasInFlight(message.channelAccountId)) {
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
      const match = this.match(item.message);
      if (match) {
        ready.push(match);
      } else if (now - item.at >= this.holdMs || !this.hasInFlight(item.message.channelAccountId)) {
        ready.push(this.resolve(item.message));
      } else {
        still.push(item);
      }
    }
    this.held = still;
    return ready;
  }

  /** Held self messages, for health metrics. */
  get heldCount(): number {
    return this.held.length;
  }

  private match(message: InboundMessage): InboundMessage | null {
    const keys = idKeys(message.channelAccountId, message.externalEventId, message.cliMsgId);
    const sent = keys.map((k) => this.sent.get(k)).find((s) => s !== undefined);
    if (!sent) return null;
    const { origin, externalMessageId } = sent;
    return { ...message, direction: 'outbound', origin, externalMessageId };
  }

  /** Unmatched self message: typed on another device of the spa (never `customer`). */
  private resolve(message: InboundMessage): InboundMessage {
    return { ...message, direction: 'outbound', origin: 'other_device', externalMessageId: null };
  }

  private hasInFlight(channelAccountId: string): boolean {
    return [...this.inFlight.values()].some((send) => send.channelAccountId === channelAccountId);
  }
}
