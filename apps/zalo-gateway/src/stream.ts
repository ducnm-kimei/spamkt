// Durable ingestion into the Redis Stream `zalo:events` (CLAUDE.md invariant 4, architecture.md
// §2.1, zalo-channel skill). One writer per Zalo account (child process). Not wired in yet: the
// session adapter (S0-10g) calls it; the worker that XREADGROUPs, commits and XACKs comes later.
//
// Contract for the caller:
// 1. `await connectRedis(...)` (resolves once Redis is ready) before opening the Zalo session.
// 2. `appendRaw(payload)` FIRST, before parsing, normalizing or holding an echo, and await its id.
// 3. Then `appendEvent(event, rawId)` for the normalized event (status events pass `null`).
// 4. Only after both resolved: advance the catch-up cursor / call `historyReceived()` / release
//    the event. A rejected append is never swallowed: the caller stops acknowledging and exits so
//    the supervisor restarts the child and the next catch-up refetches what was not written.
//    After `unavailable` the writer refuses every later append itself, so no gap can follow.
//
// Records always carry the scope this writer was created with (from the supervisor's account
// configuration), never a tenant or account taken from the provider payload (invariant 1, Q-07).
// Every record has an `append_id` (UUID v7) made once per append and reused by its retries: an
// XADD that timed out may still have been applied, so the worker dedupes entries by `append_id`.
// There is no MAXLEN/MINID trimming here: trimming could delete entries the worker has not
// committed yet. The stream grows until a consumer-side policy is chosen (see PR).
// Nothing here logs; error messages never contain payloads, URLs, hosts or Redis error text.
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
 * No new XADD attempt starts later than this after an entry's first attempt. An attempt in flight
 * at the deadline still runs to `commandTimeoutMs`, so an entry waits at most
 * DEFAULT_RETRY_DEADLINE_MS + DEFAULT_COMMAND_TIMEOUT_MS (12 s) before `unavailable`.
 */
export const DEFAULT_RETRY_DEADLINE_MS = 10_000;
export const DEFAULT_BASE_DELAY_MS = 200;
export const DEFAULT_MAX_DELAY_MS = 2000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 2000;
export const DEFAULT_READY_TIMEOUT_MS = 10_000;

const streamScopeSchema = accountScopeSchema.pick({
  tenantId: true,
  channelAccountId: true,
  kind: true,
});

/** Trusted account scope, from the supervisor's configuration (never from a payload). */
export type StreamScope = Pick<AccountScope, 'tenantId' | 'channelAccountId' | 'kind'>;

/** The single Redis command used: XADD with an auto id. Resolves with the entry id. */
export interface StreamClient {
  xadd(key: string, fields: readonly string[]): Promise<string>;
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
  ) {
    super(message);
  }
}

export interface StreamWriterOptions {
  /** Stream key; tests use their own. */
  key?: string;
  /** Appends queued or in flight before new ones are refused with `backpressure`. */
  maxPending?: number;
  /** See DEFAULT_RETRY_DEADLINE_MS. */
  retryDeadlineMs?: number;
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
  fields: string[];
  resolve: (id: string) => void;
  reject: (err: StreamWriteError) => void;
}

function positiveInt(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

/** JSON with bigint as decimal strings (zca ids can be numbers too large for a double). */
function toJson(value: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
  } catch (err) {
    throw new StreamWriteError('unserializable', `payload is not JSON (${errorName(err)})`);
  }
  if (json === undefined) throw new StreamWriteError('unserializable', 'payload is not JSON');
  return json;
}

/** A name or code safe to report: `ECONNREFUSED`, `TypeError`; never a message, host or URL. */
export function errorName(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(code)) return code;
  return err instanceof Error && /^[A-Za-z]{1,64}$/.test(err.name) ? err.name : 'Error';
}

/**
 * Appends one account's events to the stream, one XADD at a time in call order, so a raw entry
 * always precedes the normalized entry that references it.
 */
export class EventStreamWriter {
  readonly key: string;
  private readonly scope: StreamScope;
  private readonly maxPending: number;
  private readonly retryDeadlineMs: number;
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
    const parsed = streamScopeSchema.safeParse(scope);
    if (!parsed.success) throw new TypeError('invalid stream scope');
    const { tenantId, channelAccountId, kind } = parsed.data;
    // UUIDs compare case-insensitively: the config and the normalizer may differ in case.
    this.scope = {
      tenantId: tenantId.toLowerCase(),
      channelAccountId: channelAccountId.toLowerCase(),
      kind,
    };
    this.key = options.key ?? EVENTS_STREAM;
    this.maxPending = positiveInt('maxPending', options.maxPending ?? DEFAULT_MAX_PENDING);
    this.retryDeadlineMs = positiveInt(
      'retryDeadlineMs',
      options.retryDeadlineMs ?? DEFAULT_RETRY_DEADLINE_MS,
    );
    this.baseDelayMs = positiveInt('baseDelayMs', options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
    this.maxDelayMs = positiveInt('maxDelayMs', options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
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

  /** The provider payload exactly as received. Resolves with its stream entry id. */
  appendRaw(payload: unknown): Promise<string> {
    return this.append('raw', () => ['payload', toJson(payload)]);
  }

  /**
   * A normalized event, validated with `inboundEventSchema`. `rawId` is the id `appendRaw`
   * returned for its payload, so a normalization bug can be replayed from the raw entry; `null`
   * for gateway-made status events.
   */
  appendEvent(event: InboundEvent, rawId: string | null): Promise<string> {
    return this.append('event', () => {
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
      const raw = rawId === null ? [] : ['raw_id', rawId];
      return ['event_type', parsed.data.type, ...raw, 'payload', toJson(parsed.data)];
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

  private append(kind: 'raw' | 'event', body: () => string[]): Promise<string> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closing) return Promise.reject(new StreamWriteError('closed', 'writer is closed'));
    if (this.queue.length >= this.maxPending) {
      return Promise.reject(new StreamWriteError('backpressure', 'too many pending appends'));
    }
    let fields: string[];
    try {
      const { tenantId, channelAccountId, kind: channelKind } = this.scope;
      fields = [
        ...['v', RECORD_VERSION, 'kind', kind, 'append_id', this.newId(), 'tenant_id', tenantId],
        ...['channel_account_id', channelAccountId, 'channel_kind', channelKind],
        ...['appended_at', this.now().toISOString(), ...body()],
      ];
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ fields, resolve, reject });
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (let job = this.queue[0]; job; job = this.queue[0]) {
        try {
          job.resolve(await this.write(job.fields));
          this.queue.shift();
        } catch (err) {
          // Redis stayed down until the deadline: fail what is queued too and refuse every later
          // append, so nothing written after this point can hide the lost entries (invariant 4).
          this.failure = err as StreamWriteError;
          for (const queued of this.queue.splice(0)) queued.reject(this.failure);
        }
      }
    } finally {
      this.running = false;
      for (const resolve of this.drained.splice(0)) resolve();
    }
  }

  private async write(fields: readonly string[]): Promise<string> {
    const deadline = this.clock() + this.retryDeadlineMs;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.client.xadd(this.key, fields);
      } catch (err) {
        // A client that is not ready yet fails at once; it only costs a backoff, not the budget.
        const ceiling = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
        const delay = Math.round(ceiling * (0.5 + this.random() / 2));
        if (this.clock() + delay > deadline) {
          throw new StreamWriteError(
            'unavailable',
            `XADD failed after ${attempt} attempts (${errorName(err)})`,
          );
        }
        await this.sleep(delay);
      }
    }
  }
}

export interface ConnectOptions {
  commandTimeoutMs?: number;
  readyTimeoutMs?: number;
  /** Gets only `errorName(err)` of each connection error; ioredis never prints to the console. */
  onError?: (name: string) => void;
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
  );
  const redis = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout: options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
  });
  // Attached in the same tick as the constructor, before ioredis starts connecting.
  redis.on('error', (err: unknown) => onError?.(errorName(err)));
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new StreamWriteError('unavailable', `Redis not ready within ${readyTimeoutMs} ms`));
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
  };
}
