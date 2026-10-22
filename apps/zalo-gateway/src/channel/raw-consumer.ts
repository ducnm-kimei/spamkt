// Raw recovery through a per-account consumer group on the shared `zalo:events` (invariant 4,
// S0-10g7; README): an own raw entry leaves the group only once the Ingress reported it terminal,
// so the next child re-processes what a dead one left unfinished, from the stream.
// • Group `gateway:<account>` (at `$`), consumer `gateway`; XACKs only ever name it. Only `kind:
//   raw` entries of this version, tenant, account and channel kind reach the Ingress; anything
//   else is XACKed untouched.
// • `recover()` (before the session): pending entries (XPENDING + XCLAIM by page), then unread ones
//   (`>`), each own one alone through `Ingress.replay` (no new raw) + drain. A durable attempt
//   marker is counted right before each replay; beyond `maxAttempts` the entry is parked: a
//   `replay_exhausted` rejection with its raw ref, XACKed here only (the raw stays to re-drive).
// • `start()` polls `>` (no BLOCK on the writer's connection) so live raw entries stay in the PEL
//   until `complete` (Ingress `onComplete`), even if it came first. `stop()` acks until it read to
//   the end and its XACKs settled. Unfinished entries are never dropped (`maxTracked` of them
//   stop the reads). NOGROUP recreates the group before the oldest unfinished entry read (re-read
//   finished ones are XACKed); read errors for `readFailureMs` call `onFatal`. Nothing logs.
import type { Redis } from 'ioredis';
import {
  EVENTS_STREAM,
  positiveInt,
  RECORD_VERSION,
  type EventStreamWriter,
  type StreamEntryRef,
  type StreamScope,
} from '../stream.js';
import type { Ingress } from './ingest.js';

export const GROUP_PREFIX = 'gateway:';
export const CONSUMER = 'gateway';
export const DEFAULT_BATCH = 100;
export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_POLL_MS = 250;
export const DEFAULT_MAX_TRACKED = 10_000;
export const DEFAULT_READ_FAILURE_MS = 60_000; // > the writer's own outage bound (52 s default)

export interface RawStreamEntry {
  id: string;
  fields: Readonly<Partial<Record<string, string>>>;
}

/** The commands used (redisRawClient; tests may fake it). See redisRawClient for each. */
export interface RawStreamClient {
  createGroup(key: string, group: string, from: string): Promise<void>;
  pending(key: string, group: string, after: string, count: number): Promise<string[]>;
  claim(key: string, group: string, consumer: string, ids: string[]): Promise<RawStreamEntry[]>;
  read(key: string, group: string, consumer: string, count: number): Promise<RawStreamEntry[]>;
  attempt(attemptsKey: string, id: string): Promise<number>; // attempts so far, this one included
  ack(key: string, group: string, attemptsKey: string, ids: string[]): Promise<void>;
}

export interface RawConsumerOptions {
  client: RawStreamClient;
  scope: StreamScope; // trusted, the writer's (never from a payload)
  ingress: Pick<Ingress, 'replay' | 'drain'>;
  writer: Pick<EventStreamWriter, 'admit' | 'appendRejection'>;
  onFatal: (err: unknown) => unknown; // the tail failed for readFailureMs: the child exits
  onError?: (err: unknown) => unknown; // XACK/read errors (the entry stays pending)
  key?: string;
  batch?: number;
  maxAttempts?: number;
  pollMs?: number;
  maxTracked?: number;
  readFailureMs?: number;
  clock?: () => number; // monotonic ms
}

export class RawConsumerError extends Error {
  override readonly name = 'RawConsumerError';
  constructor(readonly code: 'invalid_state' | 'tail_failed') {
    super(code);
  }
}

function json(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : (JSON.parse(text) as unknown);
  } catch {
    return undefined; // replayed as malformed: a schema_mismatch rejection
  }
}

const parts = (id: string) => id.split('-').map(BigInt) as [bigint, bigint?];
function later(a: string, b: string): boolean {
  const [[am, as = 0n], [bm, bs = 0n]] = [parts(a), parts(b)];
  return am > bm || (am === bm && as > bs);
}
/** The stream id just before `id` (a group created there delivers `id` again). */
function before(id: string): string {
  const [ms, seq = 0n] = parts(id);
  return seq > 0n ? `${ms}-${seq - 1n}` : ms > 0n ? `${ms - 1n}-18446744073709551615` : '0';
}

export class RawConsumer {
  readonly key: string;
  readonly group: string;
  readonly attemptsKey: string;
  private readonly own: Pick<StreamScope, 'tenantId' | 'channelAccountId' | 'kind'>;
  private readonly o: Required<Omit<RawConsumerOptions, 'key' | 'scope'>>;
  private readonly delivered = new Set<string>(); // own raw ids in the PEL, not yet terminal
  private readonly early = new Set<string>(); // terminal, not read yet (ids after readThrough)
  private readonly acks = new Set<Promise<void>>();
  private phase: 'idle' | 'recovering' | 'live' | 'stopping' | 'stopped' = 'idle';
  private loop: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private readThrough = '0-0'; // the newest id read from the group
  private failingSince: number | null = null;

  constructor(options: RawConsumerOptions) {
    const { tenantId, channelAccountId, kind } = options.scope;
    const [t, c] = [tenantId.toLowerCase(), channelAccountId.toLowerCase()];
    this.own = { tenantId: t, channelAccountId: c, kind };
    this.key = options.key ?? EVENTS_STREAM;
    this.group = GROUP_PREFIX + this.own.channelAccountId;
    this.attemptsKey = `${this.key}:attempts:${this.group}`;
    const int = positiveInt;
    this.o = {
      ...options,
      batch: int('batch', options.batch ?? DEFAULT_BATCH),
      maxAttempts: int('maxAttempts', options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
      pollMs: int('pollMs', options.pollMs ?? DEFAULT_POLL_MS),
      maxTracked: int('maxTracked', options.maxTracked ?? DEFAULT_MAX_TRACKED),
      readFailureMs: int('readFailureMs', options.readFailureMs ?? DEFAULT_READ_FAILURE_MS),
      clock: options.clock ?? (() => performance.now()),
      onError: options.onError ?? (() => undefined),
    };
  }

  /** The Ingress `onComplete` (any outcome; a self echo once emitted + durable). Never rejects. */
  complete(raw: StreamEntryRef): Promise<void> {
    if (raw.deadLetter || this.phase === 'stopped') return Promise.resolve();
    if (this.delivered.delete(raw.id)) return this.ack([raw.id]);
    const unread = later(raw.id, this.readThrough); // `early` full: stays pending, replayed
    if (unread && this.early.size < this.o.maxTracked) this.early.add(raw.id);
    return Promise.resolve();
  }

  /** Once, before the session opens. Rejects on a Redis/Ingress failure: the child exits. */
  async recover(): Promise<void> {
    if (this.phase !== 'idle') throw new RawConsumerError('invalid_state');
    this.phase = 'recovering';
    const { client: c, batch } = this.o;
    await c.createGroup(this.key, this.group, '$');
    for (let after = '-'; this.phase === 'recovering';) {
      const ids = await c.pending(this.key, this.group, after, batch);
      if (ids.length === 0) break;
      after = ids.at(-1)!;
      await this.process(await c.claim(this.key, this.group, CONSUMER, ids));
    }
    while (this.phase === 'recovering') {
      const entries = await c.read(this.key, this.group, CONSUMER, batch);
      if (entries.length === 0) break;
      await this.process(entries);
    }
    if (this.phase === 'recovering') this.phase = 'live';
  }

  /** After `recover`: tails the group so live raw entries are in the PEL until `complete`. */
  start(): void {
    if (this.phase !== 'live' || this.loop) throw new RawConsumerError('invalid_state');
    this.loop = this.tail();
  }

  /** Ends the tail, reads what is left (acks completions it delivers), waits for XACKs in flight. */
  async stop(): Promise<void> {
    const live = this.loop !== null && this.phase === 'live';
    if (this.phase !== 'stopped') this.phase = 'stopping'; // completions are still acked
    this.wake?.();
    await this.loop;
    while (live && (await this.poll()) >= this.o.batch) continue;
    while (this.acks.size > 0) await Promise.all(this.acks);
    this.phase = 'stopped';
  }

  /** This account's raw entry in the current layout, as a raw reference; else null. */
  private ownRaw({ id, fields: f }: RawStreamEntry): StreamEntryRef | null {
    const { tenantId, channelAccountId, kind } = this.own;
    const mine = f.tenant_id === tenantId && f.channel_account_id === channelAccountId;
    if (!mine || f.v !== RECORD_VERSION || f.channel_kind !== kind || f.kind !== 'raw') return null;
    return f.append_id === undefined ? null : { id, appendId: f.append_id };
  }

  private seen(id: string): void {
    if (later(id, this.readThrough)) this.readThrough = id;
  }

  /** One recovery page: own entries one at a time (marker, then park or replay), others XACKed. */
  private async process(entries: RawStreamEntry[]): Promise<void> {
    const { client: c, ingress, writer } = this.o;
    const others: string[] = [];
    for (const entry of entries) {
      this.seen(entry.id);
      const raw = this.ownRaw(entry);
      if (!raw) others.push(entry.id);
      if (!raw || this.phase !== 'recovering') continue;
      this.delivered.add(raw.id);
      if ((await c.attempt(this.attemptsKey, raw.id)) > this.o.maxAttempts) {
        const park = () => writer.appendRejection('replay_exhausted', raw);
        const { written } = await writer.admit(park);
        await written;
        await this.complete(raw);
        continue;
      }
      const done = ingress.replay(raw, json(entry.fields.payload), entry.fields.appended_at);
      await ingress.drain();
      await done;
    }
    if (others.length > 0) await this.ack(others);
  }

  private async tail(): Promise<void> {
    while (this.phase === 'live') {
      const full = this.delivered.size >= this.o.maxTracked; // backpressure: no new reads
      if (!full && (await this.poll()) >= this.o.batch) continue;
      if (this.phase !== 'live') break;
      const timer = setTimeout(() => this.wake?.(), this.o.pollMs);
      await new Promise<void>((resolve) => (this.wake = resolve));
      clearTimeout(timer);
    }
  }

  /** One `>` read: completed and foreign entries XACKed, the others tracked. Entries read. */
  private async poll(): Promise<number> {
    let entries: RawStreamEntry[];
    try {
      entries = await this.o.client.read(this.key, this.group, CONSUMER, this.o.batch);
      this.failingSince = null;
    } catch (err) {
      await this.readFailed(err);
      return 0;
    }
    const done: string[] = [];
    for (const { id, fields } of entries) {
      // Synchronous after the read: a completion is either already in `early` or comes later.
      // Re-read up to readThrough (a recreated group) and not tracked: finished already.
      const reread = !later(id, this.readThrough) && !this.delivered.has(id);
      if (!this.ownRaw({ id, fields }) || this.early.delete(id) || reread) done.push(id);
      else this.delivered.add(id);
    }
    for (const { id } of entries) this.seen(id);
    for (const id of this.early) if (!later(id, this.readThrough)) this.early.delete(id);
    if (done.length > 0) await this.ack(done);
    return entries.length;
  }

  private async readFailed(err: unknown): Promise<void> {
    this.report(this.o.onError, err);
    if (this.phase !== 'live') return;
    const now = this.o.clock();
    this.failingSince ??= now;
    if (now - this.failingSince >= this.o.readFailureMs) {
      this.phase = 'stopped';
      this.report(this.o.onFatal, new RawConsumerError('tail_failed'));
    } else if (err instanceof Error && err.message.startsWith('NOGROUP')) {
      // Never `$`: unread entries would be skipped; before the oldest unfinished one, so it is
      // in the new PEL again.
      let from = this.readThrough;
      for (const id of this.delivered) if (later(from, before(id))) from = before(id);
      await this.o.client
        .createGroup(this.key, this.group, from)
        .catch((e: unknown) => this.report(this.o.onError, e));
    }
  }

  private ack(ids: string[]): Promise<void> {
    const p = this.o.client
      .ack(this.key, this.group, this.attemptsKey, ids)
      .catch((err: unknown) => this.report(this.o.onError, err));
    this.acks.add(p);
    void p.then(() => this.acks.delete(p));
    return p;
  }

  private report(hook: (err: unknown) => unknown, err: unknown): void {
    void Promise.resolve(err)
      .then(hook)
      .catch(() => undefined); // a throwing hook is dropped
  }
}

type Reply = [string, string[] | null];

function parseEntries(reply: unknown): RawStreamEntry[] {
  const out: RawStreamEntry[] = [];
  for (const item of (reply ?? []) as (Reply | null)[]) {
    if (!item?.[1]) continue; // an entry trimmed while pending
    const fields = Object.create(null) as Record<string, string>;
    for (let i = 0; i + 1 < item[1].length; i += 2) fields[item[1][i]!] = item[1][i + 1]!;
    out.push({ id: item[0], fields });
  }
  return out;
}

/**
 * Over ioredis, on the writer's connection (nothing blocks): XGROUP CREATE … MKSTREAM (an existing
 * group kept), XPENDING ids after `after` (exclusive), XCLAIM min-idle 0 (trimmed entries left
 * out), XREADGROUP `>`, HINCRBY of the attempt marker, XACK + HDEL in one MULTI.
 */
export function redisRawClient(redis: Redis): RawStreamClient {
  return {
    async createGroup(key, group, from) {
      try {
        await redis.xgroup('CREATE', key, group, from, 'MKSTREAM');
      } catch (err) {
        if (!(err instanceof Error && err.message.startsWith('BUSYGROUP'))) throw err;
      }
    },
    async pending(key, group, after, count) {
      const start = after === '-' ? '-' : `(${after}`;
      const rows = (await redis.xpending(key, group, start, '+', count)) as [string][];
      return rows.map(([id]) => id);
    },
    claim: async (key, group, consumer, ids) =>
      parseEntries(await redis.xclaim(key, group, consumer, 0, ...ids)),
    async read(key, group, consumer, count) {
      const args = ['COUNT', count, 'STREAMS', key, '>'] as const;
      const reply = (await redis.xreadgroup('GROUP', group, consumer, ...args)) as
        [string, Reply[]][] | null;
      return parseEntries(reply?.[0]?.[1]);
    },
    attempt: (attemptsKey, id) => redis.hincrby(attemptsKey, id, 1),
    async ack(key, group, attemptsKey, ids) {
      const replies = await redis
        .multi()
        .xack(key, group, ...ids)
        .hdel(attemptsKey, ...ids)
        .exec();
      const failed = replies?.find(([err]) => err);
      if (!replies || failed) throw failed?.[0] ?? new Error('MULTI aborted');
    },
  };
}
