// Durable ingestion into the Redis Stream `zalo:events` (invariant 4, architecture.md §2.1). One
// writer per Zalo account (child process); S0-10g wires it in, a later worker XREADGROUPs and XACKs.
//
// Caller contract: 1. `await connectRedis(...)` before opening the Zalo session. 2. `appendRaw`
// FIRST, before parsing, normalizing or holding an echo; await its ref. 3. Then `appendEvent(event,
// rawRef)` (status events pass `null`). 4. Only after both resolved: advance the catch-up cursor,
// call `historyReceived()`, release the event. A rejection is never swallowed: the caller stops
// acknowledging and exits; the restarted child's catch-up refetches what was not written. After
// `unavailable` the writer refuses every later append itself, so no gap can follow.
//
// Records carry the writer's trusted scope, never one from the payload (invariant 1, Q-07), and an
// `append_id` (UUID v7) reused by retries: a timed-out XADD may have been applied, so the worker
// dedupes by `append_id` (first wins) and joins an event to its raw entry by `raw_append_id`
// (`raw_id` is only a lookup hint). No MAXLEN/MINID: the worker trims after commit (see PR). Nothing
// here logs; error messages are constants, the underlying error is the `cause` (errorFields).
import { errorFields } from '@spamkt/logger';
import {
  accountScopeSchema,
  inboundEventSchema,
  type AccountScope,
  type InboundEvent,
} from '@spamkt/shared';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';

export const EVENTS_STREAM = 'zalo:events';
/** Bumped when the record layout changes, so the worker can read old and new entries. */
export const RECORD_VERSION = '1';

export const DEFAULT_MAX_PENDING = 1000;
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
const MAX_TIMEOUT_MS = 2 ** 31 - 1; // setTimeout's limit: larger values fire at once

const STREAM_SCOPE = { tenantId: true, channelAccountId: true, kind: true } as const;
const streamScopeSchema = accountScopeSchema.pick(STREAM_SCOPE);

/** Trusted account scope, from the supervisor's configuration (never from a payload). */
export type StreamScope = Pick<AccountScope, 'tenantId' | 'channelAccountId' | 'kind'>;

/** The single Redis command used: XADD with an auto id. Resolves with the entry id. */
export interface StreamClient {
  xadd(key: string, fields: readonly string[]): Promise<string>;
  /** False while the connection cannot take commands (reconnecting, LOADING). */
  isReady?(): boolean;
}

/** Where an append landed. Records reference each other by `appendId`, stable across retries. */
export interface StreamEntryRef {
  id: string; // of the attempt that succeeded; a duplicate may exist under an earlier id
  appendId: string;
}

export type StreamErrorCode =
  | 'backpressure' // too many appends waiting: stop accepting events, never drop them
  | 'closed' // close() was called
  | 'unavailable' // XADD kept failing until the retry deadline; sticky for this writer
  | 'unserializable' // the payload cannot be turned into JSON
  | 'invalid_event' // the event does not match inboundEventSchema
  | 'scope_mismatch'; // the event names another tenant or account than this writer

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
  key?: string; // stream key; tests use their own
  maxPending?: number; // appends queued or in flight before `backpressure`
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
  fields: string[];
  appendId: string;
  resolve: (ref: StreamEntryRef) => void;
  reject: (err: StreamWriteError) => void;
}

function positiveInt(name: string, value: number, max = Number.MAX_SAFE_INTEGER): number {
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

function toJson(value: unknown): string {
  try {
    return JSON.stringify(plain(value, new Set()));
  } catch (err) {
    throw new StreamWriteError('unserializable', 'payload is not plain JSON', { cause: err });
  }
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
 * Appends one account's events to the stream, one XADD at a time in call order, so a raw entry
 * always precedes the normalized entry that references it.
 */
export class EventStreamWriter {
  readonly key: string;
  private readonly scope: StreamScope;
  private readonly o: Required<Omit<StreamWriterOptions, 'key'>>;
  private readonly queue: Job[] = [];
  private running = false;
  private closing = false;
  private failure: StreamWriteError | null = null;
  private drained: (() => void)[] = [];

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
    this.key = options.key ?? EVENTS_STREAM;
    type IntOption = keyof StreamWriterOptions & ('maxPending' | `${string}Ms`);
    const int = (name: IntOption, fallback: number, max = MAX_TIMEOUT_MS) =>
      positiveInt(name, options[name] ?? fallback, max);
    this.o = {
      maxPending: int('maxPending', DEFAULT_MAX_PENDING, Number.MAX_SAFE_INTEGER),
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
  }

  /** Appends queued or in flight. */
  get pending(): number {
    return this.queue.length;
  }

  /** False while appends would be refused (`backpressure`, `closed` or `unavailable`). */
  get accepting(): boolean {
    return !this.closing && !this.failure && this.queue.length < this.o.maxPending;
  }

  /** The provider payload exactly as received. Resolves with where it landed. */
  appendRaw(payload: unknown): Promise<StreamEntryRef> {
    return this.append('raw', () => ['payload', toJson(payload)]);
  }

  /**
   * A normalized event, validated with `inboundEventSchema`. `raw` is what `appendRaw` returned for
   * its payload (written as `raw_append_id`, the reference, and `raw_id`, a hint), so a
   * normalization bug can be replayed; `null` for gateway-made status events.
   */
  appendEvent(event: InboundEvent, raw: StreamEntryRef | null): Promise<StreamEntryRef> {
    return this.append('event', () => {
      let parsed: ReturnType<typeof inboundEventSchema.safeParse> | null = null;
      try {
        parsed = inboundEventSchema.safeParse(event);
      } catch {
        // a throwing getter or a revoked Proxy: invalid too
      }
      if (!parsed?.success) {
        throw new StreamWriteError('invalid_event', 'event does not match inboundEventSchema');
      }
      const { tenantId, channelAccountId } = this.scope;
      if (
        parsed.data.tenantId.toLowerCase() !== tenantId ||
        parsed.data.channelAccountId.toLowerCase() !== channelAccountId
      ) {
        throw new StreamWriteError('scope_mismatch', 'event scope differs from the writer scope');
      }
      // The payload carries the same lowercase UUIDs as the record header.
      const data: Record<string, unknown> = { ...parsed.data, tenantId, channelAccountId };
      if (typeof data.externalMessageId === 'string') {
        data.externalMessageId = data.externalMessageId.toLowerCase();
      }
      const ref = raw === null ? [] : ['raw_append_id', raw.appendId, 'raw_id', raw.id];
      return ['event_type', parsed.data.type, ...ref, 'payload', toJson(data)];
    });
  }

  /** Stops accepting; resolves once every accepted append settled. Leaves Redis connected. */
  close(): Promise<void> {
    this.closing = true;
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.drained.push(resolve));
  }

  private append(kind: 'raw' | 'event', body: () => string[]): Promise<StreamEntryRef> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closing) return Promise.reject(new StreamWriteError('closed', 'writer is closed'));
    if (this.queue.length >= this.o.maxPending) {
      return Promise.reject(new StreamWriteError('backpressure', 'too many pending appends'));
    }
    let appendId: string;
    let fields: string[];
    try {
      appendId = this.o.newId();
      const { tenantId, channelAccountId, kind: channelKind } = this.scope;
      fields = [
        ...['v', RECORD_VERSION, 'kind', kind, 'append_id', appendId, 'tenant_id', tenantId],
        ...['channel_account_id', channelAccountId, 'channel_kind', channelKind],
        ...['appended_at', this.o.now().toISOString(), ...body()],
      ];
    } catch (err) {
      // Every rejection has a code, and append never throws synchronously.
      return Promise.reject(coded(err, 'unavailable', 'append failed'));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ fields, appendId, resolve, reject });
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (let job = this.queue[0]; job; job = this.queue[0]) {
        try {
          job.resolve({ id: await this.write(job.fields), appendId: job.appendId });
          this.queue.shift();
        } catch (err) {
          // Redis stayed down (or an injected sleep/clock threw): fail what is queued too and refuse
          // every later append, so nothing written after this can hide lost entries (invariant 4).
          this.failure = coded(err, 'unavailable', 'append failed');
          for (const queued of this.queue.splice(0)) queued.reject(this.failure);
        }
      }
    } finally {
      this.running = false;
      for (const resolve of this.drained.splice(0)) resolve();
    }
  }

  private async write(fields: readonly string[]): Promise<string> {
    const { retryDeadlineMs, readyTimeoutMs, baseDelayMs, maxDelayMs, clock } = this.o;
    const first = clock();
    const limit = first + readyTimeoutMs + retryDeadlineMs;
    let deadline = first + retryDeadlineMs;
    for (let attempt = 1; ; attempt++) {
      const started = clock();
      try {
        return await this.client.xadd(this.key, fields);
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
 * background. The `error` listener comes first: without one ioredis prints host and port.
 */
export async function connectRedis(url: string, options: ConnectOptions = {}): Promise<Redis> {
  const { onError } = options;
  const ms = (name: 'readyTimeoutMs' | 'commandTimeoutMs', fallback: number) =>
    positiveInt(name, options[name] ?? fallback, MAX_TIMEOUT_MS);
  const readyTimeoutMs = ms('readyTimeoutMs', DEFAULT_READY_TIMEOUT_MS);
  // 0 would mean no timeout: an XADD to a hung Redis would never settle and void every bound.
  const commandTimeout = ms('commandTimeoutMs', DEFAULT_COMMAND_TIMEOUT_MS);
  const redis = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout,
  });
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

export function redisStreamClient(redis: Redis): StreamClient {
  return {
    async xadd(key, fields) {
      const id = await redis.xadd(key, '*', ...fields);
      if (id === null) throw new Error('XADD returned no id');
      return id;
    },
    // Not `ready` while reconnecting or while the ready check waits out LOADING.
    isReady: () => redis.status === 'ready',
  };
}
