// Durable ingestion into each account's Redis Stream `zalo:events:<account>` (invariant 4,
// architecture.md §2.1). One writer per child; a later worker XREADGROUPs and XACKs.
//
// Caller contract: 1. `await connectRedis(...)` before opening the Zalo session. 2. `appendRaw`
// FIRST, before parsing, normalizing or holding an echo; await its ref. 3. Then `appendEvent(event,
// rawRef)` (status events pass `null`). 4. Only after both resolved: advance the catch-up cursor,
// call `historyReceived()`, release the event. A rejection is never swallowed: the caller stops
// acknowledging and exits; the restarted child's catch-up refetches what was not written. After
// `unavailable` the writer refuses every later append itself, so no gap can follow.
// 5. A payload that can never be written as is (a DeadLetterCode: retrying or restarting cannot fix
//    it) is not rejected: it goes to `zalo:events:dead` (same header, `error_code`, payload in a
//    tagged encoding) and resolves with `deadLetter` set. The caller continues (no restart loop).
// 6. An event naming another tenant or account than this writer is a configuration fault, not a bad
//    payload: it rejects with `scope_mismatch` and nothing of it is written to either stream (the
//    other tenant's data is never stored under this scope, invariant 1). This is checked first, on
//    the event as given, so a foreign event that is also malformed is rejected, not dead-lettered;
//    only an event whose tenantId/channelAccountId cannot be read as a string (no foreign tenant
//    identifiable) can reach the dead-letter path. Like `unavailable` it is
//    sticky. The child exits with that code; the supervisor logs and alerts and does not restart
//    the account as if the fault were transient (a restart would only hit it again).
// 7. A raw payload the normalizer rejects (`ok: false`) is recorded with `appendRejection(reason,
//    rawRef)`: a `kind: rejection` entry in `zalo:events:dead` under the writer's own scope, with
//    `rejection_code` (NORMALIZE_REJECTIONS, or PARK_REJECTIONS from raw recovery) and the raw
//    reference only; no `error_code`, no `payload` (the raw entry holds it and stays in
//    the account stream, so a parked entry can be re-driven). Never build an invalid event to
//    reach item 5. A reason
//    outside the list or a missing/malformed raw reference rejects `invalid_rejection` (a caller
//    bug, not sticky; nothing written). It resolves only once XADD succeeded: on rejection
//    (`unavailable` included) the caller must not acknowledge or discard the raw entry.
//    References are format-checked, deliberately not writer-branded: replay references another writer's raw.
//    Corrupt raws use appendMalformedRawRejection: schema_mismatch + validated raw_id, no raw_append_id.
//    Readers of `zalo:events:dead` switch on `kind` first: `raw`/`event` entries follow item 5
//    (`error_code` + `payload`), `rejection` entries carry `rejection_code` and no payload.
// 8. Waiting instead of `backpressure`: `admit(() => writer.appendRaw(x))` (or appendEvent /
//    appendRejection) runs the producer synchronously once a queue slot exists, in FIFO order of
//    `admit` calls, and resolves with `{ written }`, the producer's durable-write promise (already
//    observed, so leaving it unawaited for a while never raises unhandledRejection). The slot check
//    and the call happen in one turn, so no other caller can take the slot in between; a freed
//    slot wakes the oldest waiter at once (no polling). The producer must make exactly one append
//    call synchronously; `written` is the promise of that recorded append, whatever the producer
//    returns or throws afterwards (the append stands). No append call rejects that admission with
//    `invalid_admission`, not sticky (nothing was queued; the slot goes to the next waiter); two or
//    more are sticky `invalid_admission` (entries were queued that the caller cannot account for;
//    their promises are observed). One admission beyond `maxAdmissionWaiters` rejects
//    `admission_overflow`, only that call. The deadline is a stall bound: while anyone waits, no
//    queued append completing for `admissionTimeoutMs` rejects `admission_timeout`; each
//    completion restarts it, so a slow but moving Redis never trips it. It must exceed one entry's
//    worst case (readyTimeoutMs + retryDeadlineMs + commandTimeoutMs), so an outage the writer
//    rides out cannot trip it either. That one is sticky like `unavailable`: every waiter and every
//    later append or admission is refused, while appends already queued are still written. The
//    first sticky failure is kept. `close()` rejects waiters with `closed`; a sticky failure rejects
//    them with itself. The append methods called directly keep refusing at once with
//    `backpressure` when full.
//
// Records carry the writer's trusted scope, never one from the payload (invariant 1, Q-07), and an
// `append_id` (UUID v7) reused by retries: a timed-out XADD may have been applied. The core does
// not dedupe by `append_id`; each core handler is idempotent (messages by `zalo_msg_id`, raw by
// `stream_id`, both scoped to tenant/account). `raw_append_id` links an event to its raw append;
// `raw_id` is only a lookup hint into the account stream; a dead-lettered raw instead gives
// `raw_dead_id`, a hint into `zalo:events:dead`. Only S2-06b handles trimming
// after every group has acked. Nothing here logs; error messages are constants, the underlying
// error is the `cause` (errorFields).
import { errorFields } from '@spamkt/logger';
import {
  accountScopeSchema,
  zaloEventsStreamKey,
  zaloPinnedKey,
  ZALO_DEAD_LETTER_STREAM,
  inboundEventSchema,
  type AccountScope,
  type InboundEvent,
} from '@spamkt/shared';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { NORMALIZE_REJECTIONS, type NormalizeRejection } from './channel/normalize.js';
import type { GatewayRedisConfig } from './config.js';
import { MAX_TIMEOUT_MS, StallTimer } from './stall.js';

export const DEAD_LETTER_STREAM = ZALO_DEAD_LETTER_STREAM;
/** Bumped when the record layout changes, so the worker can read old and new entries. */
export const RECORD_VERSION = '1';
export const STREAM_ID = /^\d{1,15}-\d{1,20}$/;
export const APPEND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const DEFAULT_MAX_PENDING = 1000;
export const DEFAULT_MAX_ADMISSION_WAITERS = 16;
/** Default admissionTimeoutMs = one entry's worst case (42 s by default) plus this margin. */
export const DEFAULT_ADMISSION_MARGIN_MS = 10_000;
/**
 * While Redis is ready no XADD attempt starts later than this after an entry's first one; the one in
 * flight runs to commandTimeoutMs (12 s per entry). Not-ready time (reconnect, LOADING) extends it by
 * up to readyTimeoutMs per entry: worst case readyTimeoutMs + retryDeadlineMs + commandTimeoutMs.
 */
export const DEFAULT_RETRY_DEADLINE_MS = 10_000;
export const DEFAULT_BASE_DELAY_MS = 200;
export const DEFAULT_MAX_DELAY_MS = 2000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 2000;
/** Startup wait in `connectRedis`, and the not-ready allowance per entry in the writer. */
export const DEFAULT_READY_TIMEOUT_MS = 30_000;

const STREAM_SCOPE = { tenantId: true, channelAccountId: true, kind: true } as const;
const streamScopeSchema = accountScopeSchema.pick(STREAM_SCOPE);

/** Trusted account scope, from the supervisor's configuration (never from a payload). */
export type StreamScope = Pick<AccountScope, 'tenantId' | 'channelAccountId' | 'kind'>;

/** Appends with an auto id; dead-letter references are pinned atomically by the Redis client. */
export interface StreamClient {
  xadd(key: string, fields: readonly string[]): Promise<string>;
  /** False while the connection cannot take commands (reconnecting, LOADING). */
  isReady?(): boolean;
}

/** Where an append landed. Records reference each other by `appendId`, stable across retries. */
export interface StreamEntryRef {
  id: string; // of the attempt that succeeded; a duplicate may exist under an earlier id
  appendId: string;
  /** Set when the entry went to the dead-letter stream instead (see contract item 5). */
  deadLetter?: DeadLetterCode;
  /** Never set: keeps a RejectionRef from standing in for a raw reference (and vice versa). */
  kind?: never;
}

export type StreamErrorCode =
  | 'backpressure' // too many appends waiting: stop accepting events, never drop them
  | 'closed' // close() was called
  | 'unavailable' // XADD kept failing until the retry deadline; sticky for this writer
  | 'scope_mismatch' // an event names another tenant or account (contract item 6); sticky too
  | 'invalid_rejection' // appendRejection got a bad reason or raw reference (item 7); not sticky
  | 'admission_overflow' // more than maxAdmissionWaiters waiting in admit (item 8); that call only
  | 'admission_timeout' // no append completed for admissionTimeoutMs while admits waited; sticky
  | 'invalid_admission'; // an admit producer made no sync append (not sticky) or several (sticky)

/** What `admit` resolves with: the admitted append's durable-write promise (wrapped, not awaited). */
export interface Admission<T> {
  readonly written: Promise<T>;
}

/** Where a rejection record landed: always the dead-letter stream (`deadLetterKey`). */
export interface RejectionRef {
  id: string;
  appendId: string;
  readonly kind: 'rejection'; // the brand: not assignable to StreamEntryRef
}

/**
 * Gateway-made rejection codes: `replay_exhausted` parks a raw entry whose recovery replay was
 * attempted `maxAttempts` times (raw-consumer.ts); the raw entry itself stays in the stream.
 */
export const PARK_REJECTIONS = ['replay_exhausted'] as const;
export type RejectionCode = NormalizeRejection | (typeof PARK_REJECTIONS)[number];
/** Exactly these codes: nothing else (payload text, a DeadLetterCode) is written. */
const REJECTION_CODES: ReadonlySet<string> = new Set([...NORMALIZE_REJECTIONS, ...PARK_REJECTIONS]);

/** Deterministic per payload: dead-lettered (contract item 5), never a rejection. */
export type DeadLetterCode =
  | 'unserializable' // the payload is not plain JSON (see plain)
  | 'invalid_event'; // the event (or its raw reference) does not match inboundEventSchema

/** Thrown inside the writer for a payload that goes to the dead-letter stream; never escapes. */
class Poison extends Error {
  constructor(readonly code: DeadLetterCode) {
    super(code);
  }
}

export class StreamWriteError extends Error {
  override readonly name = 'StreamWriteError';
  constructor(
    readonly code: StreamErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface StreamWriterOptions {
  key?: string; // tests only; production always uses the account's key
  deadLetterKey?: string;
  maxPending?: number; // appends queued or in flight before `backpressure`
  maxAdmissionWaiters?: number; // `admit` calls waiting for a slot before `admission_overflow`
  /** Stall bound while admits wait (item 8); > readyTimeoutMs + retryDeadlineMs + commandTimeoutMs. */
  admissionTimeoutMs?: number;
  /**
   * Must equal the Redis client's command timeout (connectRedis `commandTimeoutMs`): the wiring
   * (g8) passes the same value to both. Only used to check admissionTimeoutMs; default 2000.
   */
  commandTimeoutMs?: number;
  /** Starts a one-shot timer (ms ≤ 2^31-1), returns its cancel function; setTimeout by default. */
  timer?: (fire: () => void, ms: number) => () => void;
  /** See DEFAULT_RETRY_DEADLINE_MS. Every `*Ms` is an integer in [1, 2^31-1]; base ≤ max delay. */
  retryDeadlineMs?: number;
  readyTimeoutMs?: number; // not-ready allowance per entry beyond the retry deadline
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number; // in [0, 1): jitter spreads accounts' retries after a Redis restart
  now?: () => Date; // wall clock for `appended_at`
  clock?: () => number; // monotonic ms for the retry deadline
  newId?: () => string; // idempotency id per append; UUID v7 by default
}

interface Job {
  key: string;
  deadLetter?: DeadLetterCode;
  fields: string[];
  appendId: string;
  resolve: (ref: StreamEntryRef) => void;
  reject: (err: StreamWriteError) => void;
}

interface Waiter {
  admitNow: () => void; // invokes the producer and settles the admission
  reject: (err: StreamWriteError) => void;
}

export function positiveInt(name: string, value: number, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${name} must be a positive integer up to ${max}`);
  }
  return value;
}

const notPlain = () => new TypeError('not plain JSON');

// Plain JSON only, written exactly: null, booleans, finite numbers, strings, arrays, objects (own
// enumerable keys, class instances too) and valid Dates (ISO). An undefined property is omitted, as
// JSON.stringify does (nothing is lost). Anything else throws, never silently dropped: undefined at
// the root or in an array, functions, symbols, bigint, NaN/±Infinity, Map, Set, Buffer/typed arrays,
// Error, other toJSON, cycles, throwing getters, revoked proxies. Each property is read once, so a
// getter or Proxy trap runs once and the copy is what gets written.
function plain(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object' || seen.has(value)) throw notPlain();
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  const tag = Object.prototype.toString.call(value);
  const custom = typeof (value as { toJSON?: unknown }).toJSON === 'function';
  if (custom || (tag !== '[object Object]' && tag !== '[object Array]')) throw notPlain();
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return Array.from({ length: value.length }, (_, i) => {
        const item: unknown = value[i];
        if (item === undefined) throw notPlain(); // a hole or undefined: null would be a guess
        return plain(item, seen);
      });
    }
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const k of Object.keys(value)) {
      const v: unknown = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = plain(v, seen); // null prototype: `__proto__` stays a key
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** The writer representation, also used to fingerprint rejected input without calling toJSON. */
export function toJson(value: unknown): string {
  try {
    return JSON.stringify(plain(value, new Set()));
  } catch {
    throw new Poison('unserializable');
  }
}

const UNREADABLE = { $type: 'unreadable' };
const base64 = (buf: ArrayBufferLike, offset = 0, length = buf.byteLength) =>
  Buffer.from(buf, offset, length).toString('base64');
/**
 * Dead-letter encoding: never throws and loses nothing silently. JSON values stay as they are;
 * others become `{ $type, value? }`: bigint, number (NaN/±Infinity), Date, bytes (typed arrays and
 * ArrayBuffer, base64), Map (entries), Set, cycle, unreadable (throwing getter, revoked proxy);
 * undefined, function and symbol carry no value, an Error only errorFields (no message), and any
 * other non-plain object (RegExp, WeakMap, Promise, boxed primitive…) only its type.
 */
function tagged(value: unknown, seen: Set<object>): unknown {
  try {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : { $type: 'number', value: String(value) };
    }
    if (typeof value === 'bigint') return { $type: 'bigint', value: value.toString() };
    if (typeof value !== 'object') return { $type: typeof value };
    if (seen.has(value)) return { $type: 'cycle' };
    if (value instanceof Error) return { $type: 'Error', value: errorFields(value) };
    if (value instanceof Date) return { $type: 'Date', value: value.toJSON() };
    if (ArrayBuffer.isView(value)) {
      return { $type: 'bytes', value: base64(value.buffer, value.byteOffset, value.byteLength) };
    }
    if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
      return { $type: 'bytes', value: base64(value) };
    }
    seen.add(value);
    try {
      const each = (items: Iterable<unknown>) => Array.from(items, (v) => tagged(v, seen));
      if (value instanceof Map) return { $type: 'Map', value: each(value.entries()) };
      if (value instanceof Set) return { $type: 'Set', value: each(value) };
      if (Array.isArray(value)) return each(value);
      const tag = Object.prototype.toString.call(value).slice(8, -1);
      if (tag !== 'Object') return { $type: tag };
      // Null prototype: an own `__proto__` key stays data instead of replacing the prototype.
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const k of Object.keys(value)) {
        try {
          out[k] = tagged((value as Record<string, unknown>)[k], seen);
        } catch {
          out[k] = UNREADABLE;
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  } catch {
    return UNREADABLE;
  }
}

/** Fields joining an event to its raw entry; a malformed reference makes the event invalid. */
function rawRef(raw: StreamEntryRef | null): string[] {
  if (raw === null) return [];
  try {
    const { id, appendId, deadLetter, kind } = raw;
    if (
      kind === undefined &&
      typeof appendId === 'string' &&
      APPEND_ID.test(appendId) &&
      typeof id === 'string' &&
      STREAM_ID.test(id)
    ) {
      return ['raw_append_id', appendId, deadLetter ? 'raw_dead_id' : 'raw_id', id];
    }
  } catch {
    // a throwing getter or revoked Proxy: invalid too
  }
  throw new Poison('invalid_event');
}

/** `err` itself when it already has a code, else wrapped; never throws (revoked Proxy errors). */
function coded(err: unknown, code: StreamErrorCode, message: string): StreamWriteError {
  try {
    if (err instanceof StreamWriteError) return err;
  } catch {
    // instanceof on a revoked Proxy throws: wrap it
  }
  return new StreamWriteError(code, message, { cause: err });
}

/**
 * Appends one account's events, one XADD at a time in call order, so a raw entry is always written
 * (to the account stream, or to `zalo:events:dead` when dead-lettered) before the normalized entry that
 * references it. Join by `raw_append_id` across both streams; `raw_id`/`raw_dead_id` say which.
 */
export class EventStreamWriter {
  readonly key: string;
  readonly deadLetterKey: string;
  private readonly scope: StreamScope;
  private readonly o: Required<Omit<StreamWriterOptions, 'key' | 'deadLetterKey'>>;
  private readonly queue: Job[] = [];
  private running = false;
  private closing = false;
  private failure: StreamWriteError | null = null;
  private drained: (() => void)[] = [];
  private readonly waiters: Waiter[] = [];
  private recording: Promise<unknown>[] | null = null; // append promises made during an admit
  private readonly stall: StallTimer; // while admits wait: a completed append is progress

  constructor(
    private readonly client: StreamClient,
    scope: StreamScope,
    options: StreamWriterOptions = {},
  ) {
    // Only these fields: a full AccountScope (selfUid…) is accepted, the strict schema checks them.
    const { tenantId, channelAccountId, kind } = scope;
    const parsed = streamScopeSchema.safeParse({ tenantId, channelAccountId, kind });
    if (!parsed.success) throw new TypeError('invalid stream scope');
    const { tenantId: t, channelAccountId: c, kind: k } = parsed.data;
    // UUIDs compare case-insensitively: the config and the normalizer may differ in case.
    this.scope = { tenantId: t.toLowerCase(), channelAccountId: c.toLowerCase(), kind: k };
    this.key = options.key ?? zaloEventsStreamKey(this.scope.channelAccountId);
    this.deadLetterKey = options.deadLetterKey ?? ZALO_DEAD_LETTER_STREAM;
    type IntOption = keyof StreamWriterOptions &
      ('maxPending' | 'maxAdmissionWaiters' | `${string}Ms`);
    const int = (name: IntOption, fallback: number, max = MAX_TIMEOUT_MS) =>
      positiveInt(name, options[name] ?? fallback, max);
    this.o = {
      maxPending: int('maxPending', DEFAULT_MAX_PENDING, Number.MAX_SAFE_INTEGER),
      maxAdmissionWaiters: int(
        'maxAdmissionWaiters',
        DEFAULT_MAX_ADMISSION_WAITERS,
        Number.MAX_SAFE_INTEGER,
      ),
      commandTimeoutMs: int('commandTimeoutMs', DEFAULT_COMMAND_TIMEOUT_MS),
      admissionTimeoutMs: 0, // set below, from the entry worst case
      timer:
        options.timer ??
        ((fire, ms) => {
          const handle = setTimeout(fire, ms);
          return () => clearTimeout(handle);
        }),
      retryDeadlineMs: int('retryDeadlineMs', DEFAULT_RETRY_DEADLINE_MS),
      readyTimeoutMs: int('readyTimeoutMs', DEFAULT_READY_TIMEOUT_MS),
      baseDelayMs: int('baseDelayMs', DEFAULT_BASE_DELAY_MS),
      maxDelayMs: int('maxDelayMs', DEFAULT_MAX_DELAY_MS),
      sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      random: options.random ?? Math.random,
      now: options.now ?? (() => new Date()),
      clock: options.clock ?? (() => performance.now()),
      newId: options.newId ?? uuidv7,
    };
    if (this.o.baseDelayMs > this.o.maxDelayMs) throw new RangeError('baseDelayMs > maxDelayMs');
    const { readyTimeoutMs, retryDeadlineMs, commandTimeoutMs } = this.o;
    const worst = readyTimeoutMs + retryDeadlineMs + commandTimeoutMs;
    this.o.admissionTimeoutMs = positiveInt(
      'admissionTimeoutMs',
      options.admissionTimeoutMs ?? worst + DEFAULT_ADMISSION_MARGIN_MS,
    );
    if (this.o.admissionTimeoutMs <= worst) {
      throw new RangeError('admissionTimeoutMs must exceed one entry worst case');
    }
    this.stall = new StallTimer({
      ...this.o,
      ms: this.o.admissionTimeoutMs,
      busy: () => this.waiters.length > 0,
      onStall: () => this.failSticky(new StreamWriteError('admission_timeout', 'appends stalled')),
      onError: (err, source) =>
        this.failSticky(coded(err, 'unavailable', `admission ${source} failed`)),
    });
  }

  /**
   * The longest an `admit` plus its own append can take before this writer fails by itself
   * (admissionTimeoutMs + one entry's worst case). A caller's own stall bound must exceed it.
   */
  get maxStallMs(): number {
    const { admissionTimeoutMs, readyTimeoutMs, retryDeadlineMs, commandTimeoutMs } = this.o;
    return admissionTimeoutMs + readyTimeoutMs + retryDeadlineMs + commandTimeoutMs;
  }

  /** `admit` calls waiting for a queue slot. */
  get admissionWaiters(): number {
    return this.waiters.length;
  }

  /**
   * Admits one append in FIFO order (contract item 8). `produce` must synchronously call one of
   * this writer's append methods and return its promise; it runs only when a slot is free, never
   * after a refusal. Resolves with `{ written }` once it ran; rejects with `invalid_admission` when
   * it ran but made no or several append calls, else (never running it) with `closed`,
   * `admission_overflow`, `admission_timeout` or the writer's sticky failure.
   */
  admit<T>(produce: () => Promise<T>): Promise<Admission<T>> {
    const refused = this.stickyRefusal();
    if (refused) return Promise.reject(refused);
    return new Promise((resolve, reject) => {
      const admitNow = () => {
        const recorded: Promise<unknown>[] = (this.recording = []);
        try {
          void Promise.resolve(produce()).catch(() => {}); // only the recorded append counts
        } catch {
          // thrown after (or instead of) its append: an append made stands, see below
        } finally {
          this.recording = null;
        }
        for (const p of recorded) void p.catch(() => {}); // observed: awaited later or never
        const err = new StreamWriteError('invalid_admission', 'producer must append once, sync');
        if (recorded.length === 1) resolve({ written: recorded[0] as Promise<T> });
        else if (recorded.length === 0) reject(err);
        else {
          this.failSticky(err);
          reject(this.failure!);
        }
      };
      if (this.waiters.length === 0 && this.queue.length < this.o.maxPending) {
        admitNow();
        return;
      }
      if (this.waiters.length >= this.o.maxAdmissionWaiters) {
        reject(new StreamWriteError('admission_overflow', 'too many waiting admissions'));
        return;
      }
      this.waiters.push({ admitNow, reject });
      if (this.waiters.length === 1) this.stall.mark();
    });
  }

  /** Appends queued or in flight. */
  get pending(): number {
    return this.queue.length;
  }

  /** False while appends are refused: `backpressure`, `closed`, `unavailable`, `scope_mismatch`. */
  get accepting(): boolean {
    return !this.closing && !this.failure && this.queue.length < this.o.maxPending;
  }

  /** The provider payload exactly as received. Resolves with where it landed. */
  appendRaw(payload: unknown): Promise<StreamEntryRef> {
    return this.track(
      this.append(
        'raw',
        payload,
        () => [],
        () => ['payload', toJson(payload)],
      ),
    );
  }

  /** Records an append's promise for a running admit producer (contract item 8). */
  private track<T>(promise: Promise<T>): Promise<T> {
    this.recording?.push(promise);
    return promise;
  }

  /**
   * A normalized event, validated with `inboundEventSchema`. `raw` is what `appendRaw` returned for
   * its payload (written as `raw_append_id`, the reference, and `raw_id` or `raw_dead_id`, a hint),
   * so a normalization bug can be replayed; `null` for gateway-made status events.
   */
  appendEvent(event: InboundEvent, raw: StreamEntryRef | null): Promise<StreamEntryRef> {
    return this.track(this.appendChecked(event, raw));
  }

  private appendChecked(event: InboundEvent, raw: StreamEntryRef | null): Promise<StreamEntryRef> {
    return this.append(
      'event',
      event,
      () => {
        this.checkScope(event); // before any dead-letter path (contract item 6)
        return rawRef(raw);
      },
      (ref) => {
        let parsed: ReturnType<typeof inboundEventSchema.safeParse> | null = null;
        try {
          parsed = inboundEventSchema.safeParse(event);
        } catch {
          // a throwing getter or a revoked Proxy: invalid too
        }
        if (!parsed?.success) throw new Poison('invalid_event');
        const { tenantId, channelAccountId } = this.scope;
        if (
          parsed.data.tenantId.toLowerCase() !== tenantId ||
          parsed.data.channelAccountId.toLowerCase() !== channelAccountId
        ) {
          // Not dead-lettered: storing it would put another tenant's data under this scope.
          throw new StreamWriteError('scope_mismatch', 'event scope differs from the writer');
        }
        // The payload carries the same lowercase UUIDs as the record header.
        const data: Record<string, unknown> = { ...parsed.data, tenantId, channelAccountId };
        if (typeof data.externalMessageId === 'string') {
          data.externalMessageId = data.externalMessageId.toLowerCase();
        }
        return ['event_type', parsed.data.type, ...ref, 'payload', toJson(data)];
      },
    );
  }

  /**
   * Best-effort scope check on the event as given, run before the raw reference or the schema can
   * dead-letter it: a readable string `tenantId`/`channelAccountId` that differs from the writer
   * (case-insensitive) rejects with `scope_mismatch`, so a foreign event that is also malformed is
   * never stored under this scope. A value that cannot be read (throwing getter, revoked Proxy,
   * non-object event) or is not a string identifies no tenant: the event goes on to the normal
   * checks (dead-letter as `invalid_event` if it fails them).
   */
  private checkScope(event: unknown): void {
    const read = (name: 'tenantId' | 'channelAccountId'): string | null => {
      try {
        const value: unknown = (event as Record<string, unknown>)[name];
        return typeof value === 'string' ? value.toLowerCase() : null;
      } catch {
        return null; // cannot tell
      }
    };
    const { tenantId, channelAccountId } = this.scope;
    const foreignTenant = read('tenantId');
    const foreignAccount = read('channelAccountId');
    if (
      (foreignTenant !== null && foreignTenant !== tenantId) ||
      (foreignAccount !== null && foreignAccount !== channelAccountId)
    ) {
      throw new StreamWriteError('scope_mismatch', 'event scope differs from the writer');
    }
  }

  /**
   * Records that the raw payload behind `raw` (what `appendRaw` returned) could not be normalized
   * (contract item 7): `kind: rejection` in the dead-letter stream with `rejection_code`,
   * `raw_append_id` and `raw_id`/`raw_dead_id`, under the writer's own scope; no payload.
   */
  appendRejection(reason: RejectionCode, raw: StreamEntryRef): Promise<RejectionRef> {
    return this.track(
      this.rejection(reason, () => {
        if (raw === null) throw new Error('missing raw reference');
        return rawRef(raw);
      }),
    );
  }

  /** Parks a corrupt raw with no usable append id; only its validated lookup id is retained. */
  appendMalformedRawRejection(rawId: string): Promise<RejectionRef> {
    return this.track(
      this.rejection('schema_mismatch', () => {
        if (typeof rawId !== 'string' || !STREAM_ID.test(rawId)) {
          throw new Error('invalid raw id');
        }
        return ['raw_id', rawId];
      }),
    );
  }

  private rejection(reason: RejectionCode, readRef: () => string[]): Promise<RejectionRef> {
    const refused = this.refusal();
    if (refused) return Promise.reject(refused);
    let fields: string[];
    let appendId: string;
    try {
      if (typeof reason !== 'string' || !REJECTION_CODES.has(reason)) {
        throw new StreamWriteError('invalid_rejection', 'invalid rejection');
      }
      let ref: string[];
      try {
        ref = readRef();
      } catch {
        // a malformed reference: never a dead-letter of its own
        throw new StreamWriteError('invalid_rejection', 'invalid rejection');
      }
      appendId = this.o.newId();
      fields = [...this.header('rejection', appendId), 'rejection_code', reason, ...ref];
    } catch (err) {
      return Promise.reject(coded(err, 'unavailable', 'append failed'));
    }
    return this.enqueue(this.deadLetterKey, fields, appendId).then((ref) => ({
      id: ref.id,
      appendId: ref.appendId,
      kind: 'rejection' as const,
    }));
  }

  /** Stops accepting; resolves once every accepted append settled. Leaves Redis connected. */
  close(): Promise<void> {
    this.closing = true;
    this.rejectWaiters(this.stickyRefusal()!);
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.drained.push(resolve));
  }

  /** Why a new append is refused right now, or null. */
  private refusal(): StreamWriteError | null {
    const sticky = this.stickyRefusal();
    if (sticky) return sticky;
    if (this.queue.length >= this.o.maxPending) {
      return new StreamWriteError('backpressure', 'too many pending appends');
    }
    return null;
  }

  /** Refusals that last: the sticky failure, or `closed`. */
  private stickyRefusal(): StreamWriteError | null {
    if (this.failure) return this.failure;
    return this.closing ? new StreamWriteError('closed', 'writer is closed') : null;
  }

  /** Sticky failure (keeps the first): waiters rejected, queued appends are still written. */
  private failSticky(err: StreamWriteError): void {
    this.failure ??= err;
    this.rejectWaiters(this.failure);
  }

  private rejectWaiters(err: StreamWriteError): void {
    this.stall.stop();
    for (const waiter of this.waiters.splice(0)) waiter.reject(err);
  }

  /** After a completed append: admit the oldest waiters into free slots, in this same turn. */
  private progress(): void {
    if (this.waiters.length === 0) return;
    if (!this.stall.mark()) return;
    while (this.waiters.length > 0 && this.queue.length < this.o.maxPending) {
      this.waiters.shift()!.admitNow(); // without an enqueue the slot goes to the next waiter
    }
    if (this.waiters.length === 0) this.stall.stop();
  }

  /** The common record header: layout version, record kind, append id and the trusted scope. */
  private header(kind: 'raw' | 'event' | 'rejection', appendId: string): string[] {
    const { tenantId, channelAccountId, kind: channelKind } = this.scope;
    return [
      ...['v', RECORD_VERSION, 'kind', kind, 'append_id', appendId, 'tenant_id', tenantId],
      ...['channel_account_id', channelAccountId, 'channel_kind', channelKind],
      ...['appended_at', this.o.now().toISOString()],
    ];
  }

  private enqueue(
    key: string,
    fields: string[],
    appendId: string,
    deadLetter?: DeadLetterCode,
  ): Promise<StreamEntryRef> {
    return new Promise((resolve, reject) => {
      this.queue.push({ key, deadLetter, fields, appendId, resolve, reject });
      void this.pump();
    });
  }

  private append(
    kind: 'raw' | 'event',
    input: unknown,
    readRef: () => string[],
    body: (ref: string[]) => string[],
  ): Promise<StreamEntryRef> {
    const refused = this.refusal();
    if (refused) return Promise.reject(refused);
    let appendId: string;
    let fields: string[];
    let key = this.key;
    let deadLetter: DeadLetterCode | undefined;
    try {
      appendId = this.o.newId();
      fields = this.header(kind, appendId);
      let ref: string[] = [];
      try {
        ref = readRef();
        fields.push(...body(ref));
      } catch (err) {
        if (!(err instanceof Poison)) throw err;
        // Only the code and the tagged input (no error message); same header and scope.
        deadLetter = err.code;
        key = this.deadLetterKey;
        const payload = JSON.stringify(tagged(input, new Set()));
        fields.push('error_code', deadLetter, ...ref, 'payload', payload);
      }
    } catch (err) {
      // Every rejection has a code, and append never throws synchronously.
      const failure = coded(err, 'unavailable', 'append failed');
      if (failure.code === 'scope_mismatch') this.failSticky(failure); // contract item 6
      return Promise.reject(failure);
    }
    return this.enqueue(key, fields, appendId, deadLetter);
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (let job = this.queue[0]; job; job = this.queue[0]) {
        let id: string;
        try {
          id = await this.write(job.key, job.fields);
        } catch (err) {
          // Redis stayed down (or an injected sleep/clock threw): fail what is queued too and refuse
          // every later append, so nothing written after this can hide lost entries (invariant 4).
          this.failSticky(coded(err, 'unavailable', 'append failed')); // keeps an earlier one
          for (const queued of this.queue.splice(0)) queued.reject(this.failure!);
          continue;
        }
        const { appendId, deadLetter } = job;
        job.resolve(deadLetter ? { id, appendId, deadLetter } : { id, appendId });
        this.queue.shift();
        this.progress(); // outside the XADD try: never classified as a Redis failure
      }
    } finally {
      this.running = false;
      for (const resolve of this.drained.splice(0)) resolve();
    }
  }

  private async write(key: string, fields: readonly string[]): Promise<string> {
    const { retryDeadlineMs, readyTimeoutMs, baseDelayMs, maxDelayMs, clock } = this.o;
    const first = clock();
    const limit = first + readyTimeoutMs + retryDeadlineMs;
    let deadline = first + retryDeadlineMs;
    for (let attempt = 1; ; attempt++) {
      const started = clock();
      try {
        return await this.client.xadd(key, fields);
      } catch (err) {
        const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
        const delay = Math.round(ceiling * (0.5 + this.o.random() / 2));
        // Waiting for a client that is not ready (reconnect, LOADING) does not use up the retry
        // budget, but only up to readyTimeoutMs in total; then the deadline is final.
        if (this.client.isReady?.() === false) {
          deadline = Math.min(limit, deadline + clock() - started + delay);
        }
        if (clock() + delay > deadline) {
          throw new StreamWriteError('unavailable', 'XADD kept failing', { cause: err });
        }
        await this.o.sleep(delay);
      }
    }
  }
}

export interface ConnectOptions {
  commandTimeoutMs?: number;
  readyTimeoutMs?: number;
  /** Gets `errorFields(err)` (type + code) of each connection error; ioredis never prints. */
  onError?: (err: ReturnType<typeof errorFields>) => void;
}

/**
 * ioredis connection, resolved once ready. Commands fail fast while disconnected (no offline queue,
 * no silent resend) so the writer's deadline and backpressure apply; ioredis reconnects in the
 * background. The `error` listener comes first: without one ioredis prints host and port. `target`:
 * the gateway config (its password never goes into a URL, #118) or a URL (tests).
 */
export async function connectRedis(
  target: string | GatewayRedisConfig,
  options: ConnectOptions = {},
): Promise<Redis> {
  const { onError } = options;
  const ms = (name: 'readyTimeoutMs' | 'commandTimeoutMs', fallback: number) =>
    positiveInt(name, options[name] ?? fallback, MAX_TIMEOUT_MS);
  const readyTimeoutMs = ms('readyTimeoutMs', DEFAULT_READY_TIMEOUT_MS);
  // 0 would mean no timeout: an XADD to a hung Redis would never settle and void every bound.
  const commandTimeout = ms('commandTimeoutMs', DEFAULT_COMMAND_TIMEOUT_MS);
  const common = { enableOfflineQueue: false, maxRetriesPerRequest: 0, commandTimeout };
  const redis =
    typeof target === 'string'
      ? new Redis(target, common)
      : new Redis({ ...common, ...target, password: target.password?.() });
  // Attached in the same tick as the constructor, before ioredis starts connecting.
  redis.on('error', (err: unknown) => {
    try {
      onError?.(errorFields(err));
    } catch {
      // A throwing onError must not escape ioredis's emit('error') (it would crash the process).
    }
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    const err = new StreamWriteError('unavailable', 'Redis not ready in time');
    timer = setTimeout(() => reject(err), readyTimeoutMs);
  });
  // ioredis keeps retrying the first connection itself; only `ready` ends the wait.
  const ready = new Promise<void>((resolve) => redis.once('ready', resolve));
  try {
    await Promise.race([ready, timeout]);
    return redis;
  } catch (err) {
    redis.disconnect();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Pin before appending: a command error can leave an extra pin, never an unprotected dead letter.
// A lost reply may duplicate the dead letter on retry; ZADD of the same raw id is idempotent.
const PIN_DEAD_SCRIPT = `
redis.call('ZADD', KEYS[2], ARGV[1], ARGV[2])
return redis.call('XADD', KEYS[1], '*', unpack(ARGV, 3))
`;

export function redisStreamClient(redis: Redis): StreamClient {
  return {
    async xadd(key, fields) {
      const field = (name: string) => {
        for (let i = 0; i + 1 < fields.length; i += 2) {
          if (fields[i] === name) return fields[i + 1];
        }
        return undefined;
      };
      const raw = field('raw_id');
      const account = field('channel_account_id');
      const dead = field('rejection_code') !== undefined || field('error_code') !== undefined;
      let id: unknown;
      if (dead && raw !== undefined) {
        const ms = /^\d+-\d+$/.test(raw) ? Number(raw.split('-')[0]) : NaN;
        if (!account || !Number.isSafeInteger(ms) || ms < 0)
          throw new Error('invalid pin reference');
        id = await redis.eval(
          PIN_DEAD_SCRIPT,
          2,
          key,
          zaloPinnedKey(account),
          String(ms),
          raw,
          ...fields,
        );
      } else {
        id = await redis.xadd(key, '*', ...fields);
      }
      if (typeof id !== 'string') throw new Error('XADD returned no id');
      return id;
    },
    // Not `ready` while reconnecting or while the ready check waits out LOADING.
    isReady: () => redis.status === 'ready',
  };
}
