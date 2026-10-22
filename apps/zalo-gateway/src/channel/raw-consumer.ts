// Raw recovery through a per-account consumer group on the shared `zalo:events` (invariant 4,
// S0-10g7): an entry leaves this account's gateway group only once the Ingress reported it
// terminal, so what a dead child left unfinished (a held self echo too) is re-processed by the
// next child from the stream, not from Zalo history.
// • Group `gateway:<channelAccountId>` (created at `$`), consumer `gateway`: one child per account.
//   Every XACK names this group (never a core group). Only `kind: raw` entries of this record
//   version, tenant, account and channel kind reach the Ingress; anything else (other accounts,
//   normalized output, another layout) is XACKed here untouched, never interpreted.
// • `recover()`, before the session opens: entries an earlier child left pending (XPENDING +
//   XCLAIM, a `batch` page at a time), then unread ones (`>` until empty). Own entries go one at a
//   time through `Ingress.replay` (no new raw) and a drain (their sends died with that child:
//   provisional `other_device`, decision 1(a)): at most two Ingress commands wait.
// • Poison: a durable attempt marker (HINCRBY, removed with the XACK) is counted right before an
//   entry's own replay, so a failure before it (Redis down) never counts; after `maxAttempts`
//   replays died in it, the entry is parked (`replay_exhausted` rejection, then XACK). A rejected
//   entry is XACKed once its rejection is durable: a restart never rejects it again.
// • `start()` polls `>` every `pollMs` (no BLOCK on the writer's connection) so live raw entries
//   sit in the PEL until `complete` (the Ingress `onComplete`); a completion before the read is
//   XACKed on delivery, `stop()` reads to the end first. NOGROUP recreates the group at the last
//   id seen; read errors for `readFailureMs` call `onFatal` (the child exits). Id sets keep
//   `maxTracked` (oldest dropped: replayed after a restart). Dead-lettered raws are not here.
// Nothing logs; Redis errors go to `onError` (never entry fields).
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
export const DEFAULT_MAX_ATTEMPTS = 3;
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

/** Adds `id`, dropping the oldest beyond `max` (insertion order). */
function remember(set: Set<string>, id: string, max: number): void {
  if (set.size >= max) set.delete(set.values().next().value!);
  set.add(id);
}

function json(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : (JSON.parse(text) as unknown);
  } catch {
    return undefined; // replayed as malformed: a schema_mismatch rejection
  }
}

/** Stream id order (`ms-seq`). */
function later(a: string, b: string): boolean {
  const [am = 0n, as = 0n] = a.split('-').map(BigInt);
  const [bm = 0n, bs = 0n] = b.split('-').map(BigInt);
  return am > bm || (am === bm && as > bs);
}

export class RawConsumer {
  readonly key: string;
  readonly group: string;
  readonly attemptsKey: string;
  private readonly own: Pick<StreamScope, 'tenantId' | 'channelAccountId' | 'kind'>;
  private readonly o: Required<Omit<RawConsumerOptions, 'key' | 'scope'>>;
  private readonly delivered = new Set<string>(); // own raw ids in the PEL, not yet terminal
  private readonly early = new Set<string>(); // terminal before the tail delivered them
  private readonly acks = new Set<Promise<void>>();
  private phase: 'idle' | 'recovering' | 'live' | 'stopped' = 'idle';
  private loop: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private lastId = '0-0'; // the newest id read or completed: where a lost group is recreated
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

  /** Own raw ids read and not yet terminal. */
  get inFlight(): number {
    return this.delivered.size;
  }

  /** The Ingress `onComplete` (any outcome; a self echo once emitted + durable). Never rejects. */
  complete(raw: StreamEntryRef): Promise<void> {
    if (raw.deadLetter || this.phase === 'stopped') return Promise.resolve();
    this.seen(raw.id);
    if (this.delivered.delete(raw.id)) return this.ack([raw.id]);
    remember(this.early, raw.id, this.o.maxTracked);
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
    this.phase = 'stopped';
    this.wake?.();
    await this.loop;
    while (live && (await this.poll()) >= this.o.batch) continue;
    while (this.acks.size > 0) await Promise.all(this.acks);
  }

  /** This account's raw entry in the current layout, as a raw reference; else null. */
  private ownRaw({ id, fields: f }: RawStreamEntry): StreamEntryRef | null {
    const { tenantId, channelAccountId, kind } = this.own;
    const mine = f.tenant_id === tenantId && f.channel_account_id === channelAccountId;
    if (!mine || f.v !== RECORD_VERSION || f.channel_kind !== kind || f.kind !== 'raw') return null;
    return f.append_id === undefined ? null : { id, appendId: f.append_id };
  }

  private seen(id: string): void {
    if (later(id, this.lastId)) this.lastId = id;
  }

  /** One recovery page: own entries one at a time (marker, then park or replay), others XACKed. */
  private async process(entries: RawStreamEntry[]): Promise<void> {
    const { client: c, ingress, writer, maxTracked } = this.o;
    const others: string[] = [];
    for (const entry of entries) {
      this.seen(entry.id);
      const raw = this.ownRaw(entry);
      if (!raw) others.push(entry.id);
      if (!raw || this.phase !== 'recovering') continue;
      remember(this.delivered, raw.id, maxTracked);
      if ((await c.attempt(this.attemptsKey, raw.id)) > this.o.maxAttempts) {
        const park = () => writer.appendRejection('replay_exhausted', raw);
        await (
          await writer.admit(park)
        ).written;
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
      if ((await this.poll()) >= this.o.batch || this.phase !== 'live') continue;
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
    for (const entry of entries) {
      this.seen(entry.id);
      // Synchronous after the read: a completion is either already in `early` or comes later.
      if (!this.ownRaw(entry) || this.early.delete(entry.id)) done.push(entry.id);
      else remember(this.delivered, entry.id, this.o.maxTracked);
    }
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
      // Never `$`: entries after the last one seen would be skipped.
      await this.o.client
        .createGroup(this.key, this.group, this.lastId)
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
    try {
      void Promise.resolve(hook(err)).catch(() => undefined);
    } catch {
      // a throwing hook is dropped
    }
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
