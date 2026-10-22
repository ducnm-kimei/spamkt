// Raw recovery through a per-account consumer group on the shared `zalo:events` (invariant 4,
// S0-10g7). Crash recovery comes from the stream itself, not from Zalo history retention: a raw
// entry is durable before it is interpreted (ingest.ts), and it leaves this account's gateway
// group only once the Ingress reported it terminal, so an entry a dead child left unfinished (a
// held self echo included) is re-processed by the next child.
// • Group `gateway:<channelAccountId>` (lowercase), consumer `gateway`: one child per account (the
//   supervisor restarts a child only after it exited). Every XACK names this group; the core's
//   groups are never touched. The group is created at `$`: earlier entries are other accounts'.
// • The stream is shared: only `kind: raw` entries of the trusted tenant + account are fed to the
//   Ingress. Others (other accounts, normalized events, a future layout) are XACKed in this group
//   at once, never interpreted, so output never loops back into ingestion.
// • `recover()` runs before the Zalo session opens: first the entries an earlier child read but
//   never finished (XPENDING + XCLAIM, `batch` at a time), then those no child read yet (`>` until
//   empty). Own raw entries go through `Ingress.replay` (no new raw append), then a drain barrier:
//   the sends behind replayed self echoes died with that child, so they leave provisional
//   `other_device` and the core upgrades them (owner decision 1(a)).
// • Poison: an entry already delivered `maxDeliveries` times (each crashing child's attempt
//   counts) is parked, not replayed: a `replay_exhausted` rejection (the durable marker, joined by
//   `raw_append_id`), then XACK. A rejected entry is XACKed once its rejection is durable, so it is
//   never re-rejected after a restart (except a crash in between: once more, bounded by the cap).
// • `start()` then tails the group (`>`, `batch` at a time, polled every `pollMs`, never BLOCK on
//   the writer's connection) only so live raw entries sit in the PEL; `complete` (the Ingress
//   `onComplete`) XACKs one once it is terminal. A completion that comes before the tail read its
//   entry is kept and XACKed on delivery. Both id sets hold at most `maxTracked` ids (oldest
//   dropped: that entry is replayed after the next restart, the core dedupes by Zalo msgId).
// • A dead-lettered raw entry is in `zalo:events:dead`, never in this group: never XACKed here.
// Cost: each account's child reads every account's entries once (shared stream). Nothing logs;
// XACK and tail read errors go to `onError` (ids only, never fields).
import type { Redis } from 'ioredis';
import {
  EVENTS_STREAM,
  positiveInt,
  type EventStreamWriter,
  type StreamEntryRef,
  type StreamScope,
} from '../stream.js';
import type { Ingress } from './ingest.js';

export const GROUP_PREFIX = 'gateway:';
export const CONSUMER = 'gateway';
export const DEFAULT_BATCH = 100;
export const DEFAULT_MAX_DELIVERIES = 5;
export const DEFAULT_POLL_MS = 250;
export const DEFAULT_MAX_TRACKED = 10_000;

export interface RawStreamEntry {
  id: string;
  fields: Readonly<Partial<Record<string, string>>>;
}

/** The consumer-group commands used (redisRawClient over ioredis; tests may fake it). */
export interface RawStreamClient {
  /** XGROUP CREATE key group $ MKSTREAM; an existing group is kept. */
  createGroup(key: string, group: string): Promise<void>;
  /** XPENDING summary rows after `after` (exclusive, `-` for the start), oldest first. */
  pending(
    key: string,
    group: string,
    after: string,
    count: number,
  ): Promise<{ id: string; deliveries: number }[]>;
  /** XCLAIM (min-idle 0) to `consumer`; entries trimmed meanwhile are left out. */
  claim(key: string, group: string, consumer: string, ids: string[]): Promise<RawStreamEntry[]>;
  /** XREADGROUP … STREAMS key `>` without BLOCK. */
  read(key: string, group: string, consumer: string, count: number): Promise<RawStreamEntry[]>;
  ack(key: string, group: string, ids: string[]): Promise<number>;
}

export interface RawConsumerOptions {
  client: RawStreamClient;
  scope: StreamScope; // trusted, the writer's (never from a payload)
  ingress: Pick<Ingress, 'replay' | 'drain'>;
  writer: Pick<EventStreamWriter, 'admit' | 'appendRejection'>;
  key?: string;
  batch?: number;
  maxDeliveries?: number;
  pollMs?: number;
  maxTracked?: number;
  sleep?: (ms: number) => Promise<void>;
  /** XACK or tail read failures (the entry stays pending: replayed after a restart). */
  onError?: (err: unknown) => unknown;
}

export class RawConsumerError extends Error {
  override readonly name = 'RawConsumerError';
  constructor(readonly code: 'invalid_state') {
    super(code);
  }
}

type Phase = 'idle' | 'recovering' | 'live' | 'stopped';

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

function isoOrUndefined(text: string | undefined): string | undefined {
  const ms = text === undefined ? Number.NaN : Date.parse(text);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

export class RawConsumer {
  readonly key: string;
  readonly group: string;
  private readonly own: { tenantId: string; channelAccountId: string };
  private readonly o: Required<Omit<RawConsumerOptions, 'key' | 'scope'>>;
  private readonly delivered = new Set<string>(); // own raw ids in the PEL, not yet terminal
  private readonly early = new Set<string>(); // terminal before the tail delivered them
  private phase: Phase = 'idle';
  private loop: Promise<void> | null = null;

  constructor(options: RawConsumerOptions) {
    const { scope } = options;
    this.own = {
      tenantId: scope.tenantId.toLowerCase(),
      channelAccountId: scope.channelAccountId.toLowerCase(),
    };
    this.key = options.key ?? EVENTS_STREAM;
    this.group = GROUP_PREFIX + this.own.channelAccountId;
    this.o = {
      ...options,
      batch: positiveInt('batch', options.batch ?? DEFAULT_BATCH),
      maxDeliveries: positiveInt('maxDeliveries', options.maxDeliveries ?? DEFAULT_MAX_DELIVERIES),
      pollMs: positiveInt('pollMs', options.pollMs ?? DEFAULT_POLL_MS),
      maxTracked: positiveInt('maxTracked', options.maxTracked ?? DEFAULT_MAX_TRACKED),
      sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      onError: options.onError ?? (() => undefined),
    };
  }

  /** Own raw ids read and not yet terminal (recovery and live). */
  get inFlight(): number {
    return this.delivered.size;
  }

  /**
   * The Ingress `onComplete`: XACKs the entry in this group once it is terminal (a self echo: after
   * the correlator emitted it and its event is durable); every outcome is terminal. Never throws or
   * rejects.
   */
  complete(raw: StreamEntryRef): Promise<void> {
    if (raw.deadLetter || this.phase === 'stopped') return Promise.resolve();
    if (this.delivered.delete(raw.id)) return this.ack([raw.id]);
    remember(this.early, raw.id, this.o.maxTracked);
    return Promise.resolve();
  }

  /**
   * Before the Zalo session opens; once. Resolves after every unfinished own raw entry was
   * re-processed or parked. A rejection (Redis, Ingress or writer failure): the child exits and the
   * next one recovers again.
   */
  async recover(): Promise<void> {
    if (this.phase !== 'idle') throw new RawConsumerError('invalid_state');
    this.phase = 'recovering';
    const { client: c, batch, maxDeliveries } = this.o;
    await c.createGroup(this.key, this.group);
    for (let after = '-'; ;) {
      const rows = await c.pending(this.key, this.group, after, batch);
      if (rows.length === 0) break;
      after = rows.at(-1)!.id;
      const ids = (park: boolean) =>
        rows.filter((r) => r.deliveries >= maxDeliveries === park).map((r) => r.id);
      await this.process(await this.claim(ids(true)), true);
      await this.process(await this.claim(ids(false)), false);
    }
    for (;;) {
      const entries = await c.read(this.key, this.group, CONSUMER, batch);
      if (entries.length === 0) break;
      await this.process(entries, false);
    }
    this.phase = 'live';
  }

  /** After `recover`: tails the group so live raw entries are in the PEL until `complete`. */
  start(): void {
    if (this.phase !== 'live' || this.loop) throw new RawConsumerError('invalid_state');
    this.loop = this.tail();
  }

  /** Ends the tail (within one poll); later completions are not acknowledged. */
  async stop(): Promise<void> {
    this.phase = 'stopped';
    await this.loop;
  }

  private claim(ids: string[]): Promise<RawStreamEntry[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return this.o.client.claim(this.key, this.group, CONSUMER, ids);
  }

  /** The entry as a raw reference when it is this account's raw entry, else null. */
  private ownRaw({ id, fields: f }: RawStreamEntry): StreamEntryRef | null {
    const { tenantId, channelAccountId } = this.own;
    const mine = f.tenant_id === tenantId && f.channel_account_id === channelAccountId;
    if (!mine || f.kind !== 'raw' || f.append_id === undefined) return null;
    return { id, appendId: f.append_id };
  }

  /** One recovery batch: foreign entries XACKed, own ones parked or replayed, then drained. */
  private async process(entries: RawStreamEntry[], park: boolean): Promise<void> {
    const { ingress, writer, maxTracked } = this.o;
    const others: string[] = [];
    const replays: Promise<void>[] = [];
    for (const entry of entries) {
      const raw = this.ownRaw(entry);
      if (!raw) {
        others.push(entry.id);
        continue;
      }
      remember(this.delivered, raw.id, maxTracked);
      if (park) {
        await (
          await writer.admit(() => writer.appendRejection('replay_exhausted', raw))
        ).written;
        await this.complete(raw);
      } else {
        const { payload, appended_at } = entry.fields;
        replays.push(ingress.replay(raw, json(payload), isoOrUndefined(appended_at)));
      }
    }
    if (others.length > 0) await this.ack(others);
    if (replays.length === 0) return;
    await ingress.drain();
    await Promise.all(replays);
  }

  private async tail(): Promise<void> {
    const { client: c, batch, pollMs, maxTracked, sleep } = this.o;
    while (this.phase === 'live') {
      let entries: RawStreamEntry[] = [];
      try {
        entries = await c.read(this.key, this.group, CONSUMER, batch);
      } catch (err) {
        this.report(err);
      }
      const done: string[] = [];
      for (const entry of entries) {
        // Recorded synchronously after the read: a completion is either before (early) or after.
        if (!this.ownRaw(entry) || this.early.delete(entry.id)) done.push(entry.id);
        else remember(this.delivered, entry.id, maxTracked);
      }
      if (done.length > 0) await this.ack(done);
      if (entries.length < batch && this.phase === 'live') await sleep(pollMs);
    }
  }

  private async ack(ids: string[]): Promise<void> {
    try {
      await this.o.client.ack(this.key, this.group, ids);
    } catch (err) {
      this.report(err);
    }
  }

  private report(err: unknown): void {
    try {
      void Promise.resolve(this.o.onError(err)).catch(() => undefined);
    } catch {
      // a throwing onError is dropped
    }
  }
}

type Reply = [string, string[] | null];

function parseEntries(reply: unknown): RawStreamEntry[] {
  const out: RawStreamEntry[] = [];
  for (const item of (reply ?? []) as (Reply | null)[]) {
    if (!item || !item[1]) continue; // an entry trimmed while pending
    const fields = Object.create(null) as Record<string, string>;
    for (let i = 0; i + 1 < item[1].length; i += 2) fields[item[1][i]!] = item[1][i + 1]!;
    out.push({ id: item[0], fields });
  }
  return out;
}

/** The consumer-group commands over ioredis, on the writer's connection (none of them blocks). */
export function redisRawClient(redis: Redis): RawStreamClient {
  return {
    async createGroup(key, group) {
      try {
        await redis.xgroup('CREATE', key, group, '$', 'MKSTREAM');
      } catch (err) {
        if (!(err instanceof Error && err.message.startsWith('BUSYGROUP'))) throw err;
      }
    },
    async pending(key, group, after, count) {
      const start = after === '-' ? '-' : `(${after}`;
      const rows = (await redis.xpending(key, group, start, '+', count)) as [
        string,
        string,
        number,
        number,
      ][];
      return rows.map(([id, , , deliveries]) => ({ id, deliveries }));
    },
    async claim(key, group, consumer, ids) {
      return parseEntries(await redis.xclaim(key, group, consumer, 0, ...ids));
    },
    async read(key, group, consumer, count) {
      const reply = (await redis.xreadgroup(
        'GROUP',
        group,
        consumer,
        'COUNT',
        count,
        'STREAMS',
        key,
        '>',
      )) as [string, Reply[]][] | null;
      return parseEntries(reply?.[0]?.[1]);
    },
    ack: (key, group, ids) => redis.xack(key, group, ...ids),
  };
}
