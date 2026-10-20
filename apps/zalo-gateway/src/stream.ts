// Durable ingestion into the Redis Stream `zalo:events` (CLAUDE.md invariant 4, architecture.md
// §2.1, zalo-channel skill). One writer per Zalo account (child process). Not wired in yet: the
// session adapter (S0-10g) calls it; the worker that XREADGROUPs, commits and XACKs comes later.
//
// Contract for the caller:
// 1. `await connectRedis(...)` (resolves once Redis is ready) before opening the Zalo session.
// 2. `appendRaw(payload)` FIRST, before parsing, normalizing or holding an echo, and await its ref.
// 3. Then `appendEvent(event, rawRef)` for the normalized event (status events pass `null`).
// 4. Only after both resolved: advance the catch-up cursor / call `historyReceived()` / release
//    the event. A rejected append is never swallowed: the caller stops acknowledging and exits so
//    the supervisor restarts the child and the next catch-up refetches what was not written.
//    After `unavailable` the writer refuses every later append itself, so no gap can follow.
// 5. A payload that can never be written as is (`unserializable`, `invalid_event`,
//    `scope_mismatch`: retrying or restarting cannot fix it) is not rejected: it goes to the
//    dead-letter stream `zalo:events:dead` (same header, `error_code`, payload in a tagged
//    encoding) and resolves with `deadLetter` set. The caller continues (no restart loop).
//
// Records always carry the scope this writer was created with (from the supervisor's account
// configuration), never a tenant or account taken from the provider payload (invariant 1, Q-07).
// Every record has an `append_id` (UUID v7) made once per append and reused by its retries: an
// XADD that timed out may still have been applied, so the worker dedupes entries by `append_id`
// (first entry wins) and joins an event to its raw entry by `raw_append_id`; `raw_id` (the stream id
// of the attempt that succeeded) is only a lookup hint and may name a dropped duplicate.
// There is no MAXLEN/MINID trimming here: trimming could delete entries the worker has not
// committed yet. The stream grows until a consumer-side policy is chosen (see PR).
// Nothing here logs. Error messages are constants (no payload, URL, host or Redis error text); the
// underlying error is the `cause`, for the gateway logger's `err` field (errorFields: type + code).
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
export const DEAD_LETTER_STREAM = 'zalo:events:dead';
/** Bumped when the record layout changes, so the worker can read old and new entries. */
export const RECORD_VERSION = '1';

export const DEFAULT_MAX_PENDING = 1000;
/**
 * While Redis is ready, no XADD attempt starts later than this after an entry's first one; the one in
 * flight runs to `commandTimeoutMs`: at most retryDeadlineMs + commandTimeoutMs (12 s) per entry.
 * Time while the client is not ready (reconnecting, Valkey LOADING its AOF) extends the deadline by
 * up to `readyTimeoutMs` per entry: worst case readyTimeoutMs + retryDeadlineMs + commandTimeoutMs.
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
  /** Set when the entry went to the dead-letter stream instead (see contract item 5). */
  deadLetter?: DeadLetterCode;
}

export type StreamErrorCode =
  | 'backpressure' // too many appends waiting: stop accepting events, never drop them
  | 'closed' // close() was called
  | 'unavailable' // XADD kept failing until the retry deadline; sticky for this writer
  // The three below are dead-lettered (contract item 5), never rejected:
  | 'unserializable' // the payload is not plain JSON (see toJson)
  | 'invalid_event' // the event does not match inboundEventSchema
  | 'scope_mismatch'; // the event names another tenant or account than this writer

/** Deterministic per payload: dead-lettered, never rejected. */
const DEAD_LETTER_CODES = ['unserializable', 'invalid_event', 'scope_mismatch'] as const;
export type DeadLetterCode = (typeof DEAD_LETTER_CODES)[number];
const isDeadLetter = (err: unknown): err is StreamWriteError & { code: DeadLetterCode } =>
  err instanceof StreamWriteError && (DEAD_LETTER_CODES as readonly string[]).includes(err.code);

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
  /** Stream keys; tests use their own. */
  key?: string;
  deadLetterKey?: string;
  /** Appends queued or in flight before new ones are refused with `backpressure`. */
  maxPending?: number;
  /** See DEFAULT_RETRY_DEADLINE_MS. */
  retryDeadlineMs?: number;
  /** Not-ready time an entry may wait beyond the retry deadline; see DEFAULT_RETRY_DEADLINE_MS. */
  readyTimeoutMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** In [0, 1); spreads retries of many accounts after a Redis restart. */
  random?: () => number;
  /** Wall clock for `appended_at`. */
  now?: () => Date;
  /** Monotonic milliseconds for the retry deadline. */
  clock?: () => number;
  /** Idempotency id per append; UUID v7 by default. */
  newId?: () => string;
}

interface Job {
  key: string;
  deadLetter?: DeadLetterCode;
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

/** Throws on anything JSON.stringify would drop or change instead of writing it lossy. */
function plainJson(this: unknown, key: string, v: unknown): unknown {
  const original = (this as Record<string, unknown>)[key];
  if (original instanceof Date && !Number.isNaN(original.getTime())) return v; // ISO string
  if (original !== v) throw new TypeError('not plain JSON'); // another toJSON (Buffer…) changed it
  if (typeof v === 'string' || typeof v === 'boolean' || v === null) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const tag = typeof v === 'object' ? Object.prototype.toString.call(v) : '';
  if (tag === '[object Object]' || tag === '[object Array]') return v;
  throw new TypeError('not plain JSON');
}

// Plain JSON only, written exactly: null, booleans, finite numbers, strings, arrays, objects (own
// enumerable keys, class instances too) and valid Dates (ISO). Anything else is `unserializable`,
// never silently dropped: undefined (also as a property), functions, symbols, bigint, NaN/±Infinity,
// Map, Set, Buffer/typed arrays, Error, other toJSON, cycles, throwing getters, revoked proxies.
function toJson(value: unknown): string {
  try {
    return JSON.stringify(value, plainJson) as string; // the root passes plainJson too
  } catch (err) {
    throw new StreamWriteError('unserializable', 'payload is not plain JSON', { cause: err });
  }
}

const UNREADABLE = { $type: 'unreadable' };
/**
 * Dead-letter encoding: never throws and loses nothing silently. JSON values stay as they are;
 * others become `{ $type, value? }`: bigint, number (NaN/±Infinity), Date, bytes (base64), Map
 * (entries), Set, cycle, unreadable (throwing getter, revoked proxy); undefined, function and
 * symbol carry no value, and an Error only errorFields (no source, description or message).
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
      const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      return { $type: 'bytes', value: bytes.toString('base64') };
    }
    seen.add(value);
    try {
      const each = (items: Iterable<unknown>) => Array.from(items, (v) => tagged(v, seen));
      if (value instanceof Map) return { $type: 'Map', value: each(value.entries()) };
      if (value instanceof Set) return { $type: 'Set', value: each(value) };
      if (Array.isArray(value)) return each(value);
      const out: Record<string, unknown> = {};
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

/**
 * Appends one account's events to the stream, one XADD at a time in call order, so a raw entry
 * always precedes the normalized entry that references it.
 */
export class EventStreamWriter {
  readonly key: string;
  readonly deadLetterKey: string;
  private readonly scope: StreamScope;
  private readonly maxPending: number;
  private readonly retryDeadlineMs: number;
  private readonly readyTimeoutMs: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => Date;
  private readonly clock: () => number;
  private readonly newId: () => string;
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
    const { tenantId: t, channelAccountId: c, kind: k } = scope;
    const parsed = streamScopeSchema.safeParse({ tenantId: t, channelAccountId: c, kind: k });
    if (!parsed.success) throw new TypeError('invalid stream scope');
    const { tenantId, channelAccountId, kind } = parsed.data;
    // UUIDs compare case-insensitively: the config and the normalizer may differ in case.
    this.scope = {
      tenantId: tenantId.toLowerCase(),
      channelAccountId: channelAccountId.toLowerCase(),
      kind,
    };
    this.key = options.key ?? EVENTS_STREAM;
    this.deadLetterKey = options.deadLetterKey ?? DEAD_LETTER_STREAM;
    type IntOption = keyof StreamWriterOptions & ('maxPending' | `${string}Ms`);
    const int = (name: IntOption, fallback: number) => positiveInt(name, options[name] ?? fallback);
    this.maxPending = int('maxPending', DEFAULT_MAX_PENDING);
    this.retryDeadlineMs = int('retryDeadlineMs', DEFAULT_RETRY_DEADLINE_MS);
    this.readyTimeoutMs = int('readyTimeoutMs', DEFAULT_READY_TIMEOUT_MS);
    this.baseDelayMs = int('baseDelayMs', DEFAULT_BASE_DELAY_MS);
    this.maxDelayMs = int('maxDelayMs', DEFAULT_MAX_DELAY_MS);
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => new Date());
    this.clock = options.clock ?? (() => performance.now());
    this.newId = options.newId ?? uuidv7;
  }

  /** Appends queued or in flight. */
  get pending(): number {
    return this.queue.length;
  }

  /** False while appends would be refused (`backpressure`, `closed` or `unavailable`). */
  get accepting(): boolean {
    return !this.closing && !this.failure && this.queue.length < this.maxPending;
  }

  /** The provider payload exactly as received. Resolves with where it landed. */
  appendRaw(payload: unknown): Promise<StreamEntryRef> {
    return this.append('raw', payload, [], () => ['payload', toJson(payload)]);
  }

  /**
   * A normalized event, validated with `inboundEventSchema`. `raw` is what `appendRaw` returned for
   * its payload, so a normalization bug can be replayed from the raw entry; `null` for gateway-made
   * status events. Written as `raw_append_id` (the reference) and `raw_id` (a hint only).
   */
  appendEvent(event: InboundEvent, raw: StreamEntryRef | null): Promise<StreamEntryRef> {
    const ref = raw === null ? [] : ['raw_append_id', raw.appendId, 'raw_id', raw.id];
    return this.append('event', event, ref, () => {
      const parsed = inboundEventSchema.safeParse(event);
      if (!parsed.success) {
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
      return ['event_type', parsed.data.type, ...ref, 'payload', toJson(data)];
    });
  }

  /**
   * Stops accepting appends and resolves once every accepted one was written or rejected. Bounded
   * by the retry deadline (see DEFAULT_RETRY_DEADLINE_MS). Does not close the Redis connection.
   */
  close(): Promise<void> {
    this.closing = true;
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.drained.push(resolve));
  }

  private append(
    kind: 'raw' | 'event',
    input: unknown,
    ref: string[],
    body: () => string[],
  ): Promise<StreamEntryRef> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closing) return Promise.reject(new StreamWriteError('closed', 'writer is closed'));
    if (this.queue.length >= this.maxPending) {
      return Promise.reject(new StreamWriteError('backpressure', 'too many pending appends'));
    }
    const appendId = this.newId();
    let fields: string[];
    let key = this.key;
    let deadLetter: DeadLetterCode | undefined;
    try {
      const { tenantId, channelAccountId, kind: channelKind } = this.scope;
      fields = [
        ...['v', RECORD_VERSION, 'kind', kind, 'append_id', appendId, 'tenant_id', tenantId],
        ...['channel_account_id', channelAccountId, 'channel_kind', channelKind],
        ...['appended_at', this.now().toISOString()],
      ];
      try {
        fields.push(...body());
      } catch (err) {
        if (!isDeadLetter(err)) throw err;
        // Only the code and the tagged payload (no error message); same header and scope.
        deadLetter = err.code;
        key = this.deadLetterKey;
        const payload = JSON.stringify(tagged(input, new Set()));
        fields.push('error_code', deadLetter, ...ref, 'payload', payload);
      }
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ key, deadLetter, fields, appendId, resolve, reject });
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (let job = this.queue[0]; job; job = this.queue[0]) {
        try {
          const id = await this.write(job.key, job.fields);
          const { appendId, deadLetter } = job;
          job.resolve(deadLetter ? { id, appendId, deadLetter } : { id, appendId });
          this.queue.shift();
        } catch (err) {
          // Redis stayed down until the deadline: fail what is queued too and refuse every later
          // append, so nothing written after this point can hide the lost entries (invariant 4).
          // Anything else (an injected sleep or clock threw) still fails with a code. Nothing here
          // reads the error (a revoked Proxy throws even on instanceof), so every job settles.
          this.failure = new StreamWriteError('unavailable', 'append failed', { cause: err });
          try {
            if (err instanceof StreamWriteError) this.failure = err;
          } catch {
            // keep the wrapper
          }
          for (const queued of this.queue.splice(0)) queued.reject(this.failure);
        }
      }
    } finally {
      this.running = false;
      for (const resolve of this.drained.splice(0)) resolve();
    }
  }

  private async write(key: string, fields: readonly string[]): Promise<string> {
    const first = this.clock();
    const limit = first + this.readyTimeoutMs + this.retryDeadlineMs;
    let deadline = first + this.retryDeadlineMs;
    for (let attempt = 1; ; attempt++) {
      const started = this.clock();
      try {
        return await this.client.xadd(key, fields);
      } catch (err) {
        const ceiling = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
        const delay = Math.round(ceiling * (0.5 + this.random() / 2));
        // Waiting for a client that is not ready (reconnect, LOADING) does not use up the retry
        // budget, but only up to readyTimeoutMs in total; then the deadline is final.
        if (this.client.isReady?.() === false) {
          deadline = Math.min(limit, deadline + this.clock() - started + delay);
        }
        if (this.clock() + delay > deadline) {
          throw new StreamWriteError('unavailable', 'XADD kept failing', { cause: err });
        }
        await this.sleep(delay);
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
 * ioredis connection for the writer, resolved once it is ready. Commands fail fast while
 * disconnected (no offline queue, no silent resend) so the writer's own deadline and backpressure
 * apply; ioredis keeps reconnecting in the background. The `error` listener is attached before
 * connecting: without one ioredis prints the error with host and port to the console.
 */
export async function connectRedis(url: string, options: ConnectOptions = {}): Promise<Redis> {
  const { onError } = options;
  const readyTimeoutMs = positiveInt(
    'readyTimeoutMs',
    options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  );
  // 0 would mean no timeout: an XADD to a hung Redis would never settle and void every bound.
  const commandTimeout = positiveInt(
    'commandTimeoutMs',
    options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  );
  const redis = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout,
  });
  // Attached in the same tick as the constructor, before ioredis starts connecting.
  redis.on('error', (err: unknown) => onError?.(errorFields(err)));
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new StreamWriteError('unavailable', 'Redis not ready in time'));
    }, readyTimeoutMs);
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
