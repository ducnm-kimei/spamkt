// S3-16b; US-INB-14/15; brainstorm §3.2; CLAUDE.md invariant 4: the waiting mark of one
// conversation after one stored message. Pure (no DB): the repository reads the state, the facts
// and the DB clock, and writes the decision. Timestamps are the DB's canonical UTC text
// (microseconds); a mark written back is always one of the input strings, never a new one.
import type { MessageDelivery, MessageOrigin } from '@spamkt/shared';

export interface SlaState {
  awaitingSince: string | null;
  notifiedSince: string | null;
}
export interface SlaMessage {
  sentAt: string;
  origin: MessageOrigin;
  delivery: MessageDelivery;
}
export interface SlaFacts {
  /** A staff/other_device message after msg.sentAt (and before the mark, when there is one). */
  replyAfter: boolean;
  /** The earliest customer message after msg.sentAt (read for a reply only). */
  nextCustomerAfter: string | null;
}
export interface SlaContext {
  slaMinutes: number | null;
  /** The DB clock. */
  now: string;
}
export interface SlaDecision {
  next: SlaState;
  response: { inboundAt: string; respondedAt: string } | null;
  schedule: boolean;
}

/** Microseconds since the epoch: Date.parse plus the sub-millisecond digits it drops. */
function micros(iso: string): number {
  const fraction = /\.(\d+)Z$/.exec(iso)?.[1] ?? '';
  return Date.parse(iso) * 1000 + Number(fraction.padEnd(6, '0').slice(3, 6));
}

export function nextSla(
  state: SlaState,
  msg: SlaMessage,
  facts: SlaFacts,
  ctx: SlaContext,
): SlaDecision {
  const unchanged: SlaDecision = { next: { ...state }, response: null, schedule: false };
  const t = micros(msg.sentAt);
  const mark = state.awaitingSince === null ? null : micros(state.awaitingSince);
  if (msg.origin === 'customer') {
    if ((mark !== null && t >= mark) || facts.replyAfter) return unchanged;
    // Same wait already notified (a late, earlier customer message): the new mark stays notified.
    const notified = mark !== null && state.notifiedSince === state.awaitingSince;
    const next = {
      awaitingSince: msg.sentAt,
      notifiedSince: notified ? msg.sentAt : state.notifiedSince,
    };
    if (notified || ctx.slaMinutes === null) return { next, response: null, schedule: false };
    // A catch-up message already beyond the threshold: marked, never alerted.
    if (msg.delivery !== 'live' && t <= micros(ctx.now) - ctx.slaMinutes * 60_000_000)
      return { next: { ...next, notifiedSince: msg.sentAt }, response: null, schedule: false };
    return { next, response: null, schedule: true };
  }
  if (msg.origin === 'staff' || msg.origin === 'other_device') {
    if (mark === null || t < mark) return unchanged;
    const awaitingSince = facts.nextCustomerAfter;
    const due = awaitingSince !== null && ctx.slaMinutes !== null;
    // A catch-up reply whose next customer message is already beyond the threshold: marked
    // notified, never alerted (as a catch-up customer message).
    const caughtUp =
      due &&
      msg.delivery !== 'live' &&
      micros(awaitingSince!) <= micros(ctx.now) - ctx.slaMinutes! * 60_000_000;
    return {
      next: { awaitingSince, notifiedSince: caughtUp ? awaitingSince : state.notifiedSince },
      response: { inboundAt: state.awaitingSince!, respondedAt: msg.sentAt },
      schedule: due && !caughtUp,
    };
  }
  return unchanged;
}
