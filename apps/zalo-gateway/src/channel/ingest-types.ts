// Pure types and constants of the ingress (ingest.ts). No I/O, no logging.
import type { StreamEntryRef } from '../stream.js';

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

/** What `appendRaw` receives: the listener name and its arguments exactly as received. */
export interface RawEnvelope {
  listener: 'message' | 'undo' | 'old_messages' | AuxiliaryEvent;
  threadType?: unknown; // `old_messages` only: the listener's second argument
  rest?: unknown[]; // auxiliary events: every listener argument after the first
  invalid?: true; // `old_messages` whose batch was not an array: replay rejects it the same way
  receivedAt?: string; // the arrival time stamped on enqueue, reused by replay
  payload: unknown;
}

/** The correlator context of one raw entry: small plain data, never a closure (origin.ts). */
export interface EntryContext {
  readonly raw: StreamEntryRef;
  readonly seq: number; // work sequence, allocated in pump order
}

/** How a raw entry ended; `dead_letter`: the raw entry or its event is in `zalo:events:dead`. */
export type IngressOutcome = 'event' | 'dead_letter' | 'rejected' | 'raw_only';

export const DEFAULT_MAX_COMMANDS = 1000;
export const DEFAULT_OUTPUT_WINDOW = 64;
/** Default stallTimeoutMs = writer.maxStallMs (94 s with writer defaults) + this margin. */
export const STALL_MARGIN_MS = 10_000;

export type IngressErrorCode =
  | 'unknown_listener' // a caller bug: that call only, nothing written
  | 'invalid_send' // a malformed send notification: that call only (do not send)
  | 'scope_mismatch' // a send notification for another account: that call only (do not send)
  | 'ingest_overloaded' // the command queue (pending barriers included) is full: sticky
  | 'ingest_stalled'; // queued commands made no progress for stallTimeoutMs: sticky

export class IngressError extends Error {
  override readonly name = 'IngressError';
  constructor(readonly code: IngressErrorCode) {
    super(code); // a stable code, never payload text
  }
}
