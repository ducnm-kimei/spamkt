// Pure types and constants of the ingress (ingest.ts). No I/O, no logging.
import type { StreamEntryRef } from '../stream.js';

/** What `appendRaw` receives: the listener name and its arguments exactly as received. */
export interface RawEnvelope {
  listener: 'message' | 'undo' | 'old_messages';
  threadType?: unknown; // `old_messages` only: the listener's second argument
  payload: unknown;
}

/** The correlator context of one raw entry: small plain data, never a closure (origin.ts). */
export interface EntryContext {
  readonly raw: StreamEntryRef;
  readonly seq: number; // work sequence, allocated in pump order
}

/** How a raw entry ended; `dead_letter`: the raw entry or its event is in `zalo:events:dead`. */
export type IngressOutcome = 'event' | 'dead_letter' | 'rejected';

export const DEFAULT_MAX_COMMANDS = 1000;
export const DEFAULT_OUTPUT_WINDOW = 64;

export type IngressErrorCode = 'ingest_overloaded'; // the command queue is full: sticky

export class IngressError extends Error {
  override readonly name = 'IngressError';
  constructor(readonly code: IngressErrorCode) {
    super(code); // a stable code, never payload text
  }
}
