// Durable ingestion into the Redis Stream `zalo:events` (CLAUDE.md invariant 4, architecture.md
// §2.1, zalo-channel skill). One writer per Zalo account (child process). Not wired in yet: the
// session adapter (S0-10g) calls it; the worker that XREADGROUPs, commits and XACKs comes later.
//
// Contract for the caller:
// 1. `appendRaw(payload)` FIRST, before parsing, normalizing or holding an echo, and await its id.
// 2. Then `appendEvent(event, rawId)` for the normalized event (status events pass `null`).
// 3. Only after both resolved: advance the catch-up cursor / call `historyReceived()` / release
//    the event. A rejected append is never swallowed: the caller stops acknowledging and exits so
//    the supervisor restarts the child and the next catch-up refetches what was not written.
//
// Records always carry the scope this writer was created with (from the supervisor's account
// configuration), never a tenant or account taken from the provider payload (invariant 1, Q-07).
// There is no MAXLEN/MINID trimming here: trimming could delete entries the worker has not
// committed yet. The stream grows until a consumer-side policy is chosen (see PR).
// Nothing here logs; error messages never contain payloads, URLs or Redis error text.
import { Redis } from 'ioredis';

export const EVENTS_STREAM = 'zalo:events';
/** Bumped when the record layout changes, so the worker can read old and new entries. */
export const RECORD_VERSION = '1';

export const DEFAULT_MAX_PENDING = 1000;
export const DEFAULT_MAX_ATTEMPTS = 6;
export const DEFAULT_BASE_DELAY_MS = 200;
export const DEFAULT_MAX_DELAY_MS = 5000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANNEL_KINDS = ['zalo_personal', 'zalo_oa'] as const;

/** Trusted account scope, from the supervisor's configuration (never from a payload). */
export interface StreamScope {
  tenantId: string;
  channelAccountId: string;
  kind: (typeof CHANNEL_KINDS)[number];
}

/** A normalized `InboundEvent` (packages/shared); only the fields the writer checks. */
export interface NormalizedEvent {
  type: string;
  tenantId: string;
  channelAccountId: string;
}

/** The single Redis command used: XADD with an auto id. Resolves with the entry id. */
export interface StreamClient {
  xadd(key: string, fields: readonly string[]): Promise<string>;
}

export type StreamErrorCode =
  | 'backpressure' // too many appends waiting: stop accepting events, never drop them
  | 'closed' // close() was called
  | 'unavailable' // XADD kept failing after every retry
  | 'unserializable' // the payload cannot be turned into JSON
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
  /** XADD attempts per entry, the first included. */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** In [0, 1); spreads retries of many accounts after a Redis restart. */
  random?: () => number;
  now?: () => Date;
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

function errorName(err: unknown): string {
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
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => Date;
  private readonly queue: Job[] = [];
  private running = false;
  private closing = false;
  private drained: (() => void)[] = [];

  constructor(
    private readonly client: StreamClient,
    scope: StreamScope,
    options: StreamWriterOptions = {},
  ) {
    const { tenantId, channelAccountId, kind } = scope;
    if (!UUID.test(tenantId) || !UUID.test(channelAccountId) || !CHANNEL_KINDS.includes(kind)) {
      throw new TypeError('invalid stream scope');
    }
    this.scope = { tenantId, channelAccountId, kind };
    this.key = options.key ?? EVENTS_STREAM;
    this.maxPending = positiveInt('maxPending', options.maxPending ?? DEFAULT_MAX_PENDING);
    this.maxAttempts = positiveInt('maxAttempts', options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.baseDelayMs = positiveInt('baseDelayMs', options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
    this.maxDelayMs = positiveInt('maxDelayMs', options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => new Date());
  }

  /** Appends queued or in flight. */
  get pending(): number {
    return this.queue.length;
  }

  /** False while appends would be refused (`backpressure` or `closed`). */
  get accepting(): boolean {
    return !this.closing && this.queue.length < this.maxPending;
  }

  /** The provider payload exactly as received. Resolves with its stream entry id. */
  appendRaw(payload: unknown): Promise<string> {
    return this.append('raw', () => ['payload', toJson(payload)]);
  }

  /**
   * A normalized event. `rawId` is the id `appendRaw` returned for its payload, so a
   * normalization bug can be replayed from the raw entry; `null` for gateway-made status events.
   */
  appendEvent(event: NormalizedEvent, rawId: string | null): Promise<string> {
    return this.append('event', () => {
      const { tenantId, channelAccountId } = this.scope;
      if (event.tenantId !== tenantId || event.channelAccountId !== channelAccountId) {
        throw new StreamWriteError('scope_mismatch', 'event scope differs from the writer scope');
      }
      const raw = rawId === null ? [] : ['raw_id', rawId];
      return ['event_type', String(event.type), ...raw, 'payload', toJson(event)];
    });
  }

  /**
   * Stops accepting appends and resolves once every accepted one was written or rejected. Bounded:
   * each entry gets at most `maxAttempts` tries. Does not close the Redis connection.
   */
  close(): Promise<void> {
    this.closing = true;
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.drained.push(resolve));
  }

  private append(kind: 'raw' | 'event', body: () => string[]): Promise<string> {
    if (this.closing) return Promise.reject(new StreamWriteError('closed', 'writer is closed'));
    if (this.queue.length >= this.maxPending) {
      return Promise.reject(new StreamWriteError('backpressure', 'too many pending appends'));
    }
    let fields: string[];
    try {
      const { tenantId, channelAccountId, kind: channelKind } = this.scope;
      fields = [
        ...['v', RECORD_VERSION, 'kind', kind, 'tenant_id', tenantId],
        ...['channel_account_id', channelAccountId, 'channel_kind', channelKind],
        ...['received_at', this.now().toISOString(), ...body()],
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
          // Redis stayed down for every retry: fail what is queued too (it would wait just as
          // long), so the caller restarts and catch-up refetches. New appends are accepted again.
          const failed = this.queue.splice(0);
          for (const queued of failed) queued.reject(err as StreamWriteError);
        }
      }
    } finally {
      this.running = false;
      for (const resolve of this.drained.splice(0)) resolve();
    }
  }

  private async write(fields: readonly string[]): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.client.xadd(this.key, fields);
      } catch (err) {
        if (attempt >= this.maxAttempts) {
          throw new StreamWriteError(
            'unavailable',
            `XADD failed after ${attempt} attempts (${errorName(err)})`,
          );
        }
        const ceiling = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
        await this.sleep(Math.round(ceiling * (0.5 + this.random() / 2)));
      }
    }
  }
}

/**
 * ioredis connection for the writer. Commands fail fast while disconnected (no offline queue, no
 * silent resend) so the writer's own bounded retry and backpressure apply; ioredis keeps
 * reconnecting in the background. A command that timed out may still have been applied: the retry
 * then adds a duplicate, which the consumer drops by `(channel_account_id, zalo_msg_id)`.
 */
export function connectRedis(url: string, commandTimeoutMs = 5000): Redis {
  return new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout: commandTimeoutMs,
  });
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
