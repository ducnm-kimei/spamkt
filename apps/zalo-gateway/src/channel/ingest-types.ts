// Pure types, constants and helpers of the ingress orchestration (ingest.ts). No I/O, no logging.
import type { InboundMessage } from '@spamkt/shared';
import { StreamWriteError } from '../stream.js';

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
export const isAuxiliary = (name: unknown): name is AuxiliaryEvent =>
  typeof name === 'string' && AUXILIARY.has(name);

export type RawListener = 'message' | 'undo' | 'old_messages' | AuxiliaryEvent;

/** The record `appendRaw` receives: the listener name and its argument exactly as received. */
export interface RawEnvelope {
  listener: RawListener;
  /** `old_messages` only: the listener's second argument, as received. */
  threadType?: unknown;
  payload: unknown;
}

/**
 * What became of a raw entry once it may be acknowledged. `dead_letter`: the raw entry itself or
 * its event went to `zalo:events:dead` (`raw.deadLetter` set: `raw.id` is a dead-stream id).
 */
export type IngressOutcome = 'event' | 'dead_letter' | 'rejected' | 'raw_only';

export const DEFAULT_MAX_QUEUED = 1000;
export const DEFAULT_STALL_TIMEOUT_MS = 30_000;
/** Backoff while the writer is full: doubles from the base, never longer than the max. */
export const BACKPRESSURE_BASE_MS = 20;
export const BACKPRESSURE_MAX_MS = 200;
/** How often a history batch checks for room in the step backlog. */
export const ADMIT_POLL_MS = 50;

export type IngressErrorCode =
  | 'unknown_listener' // a caller bug: not sticky, nothing written
  | 'untracked_message' // the correlator emitted a message we never gave it: sticky
  | 'ingest_overloaded'; // backlog over maxQueued or stalled past stallTimeoutMs: sticky

export class IngressError extends Error {
  override readonly name = 'IngressError';
  constructor(readonly code: IngressErrorCode) {
    super(code); // a stable code, never payload text
  }
}

export const overloaded = () => new IngressError('ingest_overloaded');

export const isBackpressure = (err: unknown) =>
  err instanceof StreamWriteError && err.code === 'backpressure';

type Thread = Pick<InboundMessage, 'channelAccountId' | 'threadType' | 'threadId'>;

/** Identity the correlator keeps on every message it returns (it spreads the input). */
export const trackKey = (t: Thread, msgId: string) =>
  [t.channelAccountId, t.threadType, t.threadId, msgId].join('\u0000');
