// Raw recovery via group `gateway:<account>` on its account stream (invariant 4, S0-10g7;
// README): an own raw entry is XACKed (only ever in this group) once the Ingress reported it
// terminal; foreign scopes are XACKed untouched and reported once per batch; own non-raw entries
// are silently XACKed. `recover()` replays what a
// dead child left one entry at a time after a durable attempt marker; beyond `maxAttempts`, or
// malformed (other layout, no append id), it is parked (rejection with its raw ref, raw kept).
// `start()` polls `>`; unfinished entries and completions are never dropped. Startup checks only
// the legacy stream length and warns once if nonempty; no payload is read or logged.
import type { Redis } from 'ioredis';
import {
  ZALO_GATEWAY_GROUP_PREFIX,
  ZALO_LEGACY_STREAM,
  ZALO_STREAM_INDEX,
  ZALO_CORE_GROUP,
  ZALO_CORE_BOOTSTRAP_CONSUMER,
  zaloEventsStreamKey,
  zaloGatewayGroup,
} from '@spamkt/shared';
import {
  positiveInt,
  RECORD_VERSION,
  type EventStreamWriter,
  type StreamEntryRef,
  type StreamScope,
} from '../stream.js';
import { createGatewayLogger, GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import type { Ingress } from './ingest.js';

export const GROUP_PREFIX = ZALO_GATEWAY_GROUP_PREFIX;
export const CONSUMER = 'gateway';

export interface RawStreamEntry {
  id: string;
  fields: Readonly<Partial<Record<string, string>>>;
}

/** The commands used (redisRawClient; tests may fake it). See redisRawClient for each. */
export interface RawStreamClient {
  register(indexKey: string, channelAccountId: string): Promise<void>;
  createGroup(key: string, group: string, from: string): Promise<string>; // its last-delivered id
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
  writer: Pick<EventStreamWriter, 'admit' | 'appendRejection' | 'appendMalformedRawRejection'>;
  onFatal: (err: unknown) => unknown; // the tail failed for readFailureMs: the child exits
  onError?: (err: unknown) => unknown; // XACK/read errors (the entry stays pending)
  key?: string;
  indexKey?: string;
  batch?: number;
  maxAttempts?: number;
  pollMs?: number;
  maxTracked?: number;
  readFailureMs?: number;
  clock?: () => number; // monotonic ms
}

export class RawConsumerError extends Error {
  override readonly name = 'RawConsumerError';
  constructor(
    readonly code: 'invalid_state' | 'tail_failed' | 'malformed_entry' | 'foreign_entry',
  ) {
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

const parts = (id: string) => id.split('-').map(BigInt) as [bigint, bigint?]; // ms, seq
function later(a: string, b: string): boolean {
  const [[am, as = 0n], [bm, bs = 0n]] = [parts(a), parts(b)];
  return am > bm || (am === bm && as > bs);
}
const max = (a: string, b: string) => (later(a, b) ? a : b);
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
  private recovery: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private readThrough = '0-0'; // the newest id read from the group
  private failingSince: number | null = null;

  constructor(options: RawConsumerOptions) {
    const { tenantId, channelAccountId, kind } = options.scope;
    const [t, c] = [tenantId.toLowerCase(), channelAccountId.toLowerCase()];
    this.own = { tenantId: t, channelAccountId: c, kind };
    this.key = options.key ?? zaloEventsStreamKey(this.own.channelAccountId);
    this.group = zaloGatewayGroup(this.own.channelAccountId);
    this.attemptsKey = `${this.key}:attempts:${this.group}`;
    const int = positiveInt;
    this.o = {
      ...options,
      indexKey: options.indexKey ?? ZALO_STREAM_INDEX,
      batch: int('batch', options.batch ?? 100),
      maxAttempts: int('maxAttempts', options.maxAttempts ?? 5),
      pollMs: int('pollMs', options.pollMs ?? 250),
      maxTracked: int('maxTracked', options.maxTracked ?? 10_000),
      readFailureMs: int('readFailureMs', options.readFailureMs ?? 60_000), // > writer's 52 s
      clock: options.clock ?? (() => performance.now()),
      onError: options.onError ?? (() => undefined),
    };
  }

  /** The Ingress `onComplete` (any outcome; a self echo once emitted + durable). Never rejects. */
  complete(raw: StreamEntryRef): Promise<void> {
    if (raw.deadLetter || this.phase === 'stopped') return Promise.resolve();
    if (this.delivered.delete(raw.id)) return this.ack([raw.id]);
    if (later(raw.id, this.readThrough)) this.early.add(raw.id); // never dropped
    if (this.early.size >= this.o.maxTracked) this.wake?.(); // full: the tail reads forward
    return Promise.resolve();
  }

  /** Once, before the session opens. Rejects on a failure or a stop: the child exits. */
  recover(): Promise<void> {
    if (this.phase !== 'idle') return Promise.reject(new RawConsumerError('invalid_state'));
    this.phase = 'recovering';
    return (this.recovery = this.recoverAll());
  }

  private async recoverAll(): Promise<void> {
    const { client: c, batch } = this.o;
    await c.register(this.o.indexKey, this.own.channelAccountId);
    // Per-account stream: a missing group (first start or destroyed while down) re-reads
    // retained entries instead of skipping unread ones; downstream deduplicates replays.
    this.readThrough = await c.createGroup(this.key, this.group, '0');
    for (let after = '-'; this.phase === 'recovering';) {
      const ids = await c.pending(this.key, this.group, after, batch);
      if (ids.length === 0) break;
      after = ids.at(-1)!;
      const entries = await c.claim(this.key, this.group, CONSUMER, ids);
      const claimed = new Set(entries.map(({ id }) => id));
      const missing = ids.filter((id) => !claimed.has(id));
      if (missing.length > 0) await this.ack(missing); // trimmed pending: clear attempt markers too
      await this.process(entries);
    }
    while (this.phase === 'recovering') {
      const entries = await c.read(this.key, this.group, CONSUMER, batch);
      if (entries.length === 0) break;
      await this.process(entries);
    }
    if (this.phase !== 'recovering') throw new RawConsumerError('invalid_state'); // stopped
    this.phase = 'live';
  }

  start(): void {
    if (this.phase !== 'live' || this.loop) throw new RawConsumerError('invalid_state');
    this.loop = this.tail().catch(() => this.fail()); // e.g. a park the writer refused
  }

  /** Awaits recovery's current entry and the tail, reads to the end, settles in-flight XACKs. */
  async stop(): Promise<void> {
    const live = this.loop !== null && this.phase === 'live';
    if (this.phase !== 'stopped') this.phase = 'stopping'; // completions are still acked
    this.wake?.();
    await Promise.allSettled([this.recovery, this.loop]);
    while (live && (await this.poll()) >= this.o.batch) continue;
    while (this.acks.size > 0) await Promise.all(this.acks);
    this.phase = 'stopped';
  }

  /** This account's raw entry; `appendId` '' when malformed (other layout, no append id). */
  private ownRaw({ id, fields: f }: RawStreamEntry): StreamEntryRef | null {
    const { tenantId, channelAccountId, kind } = this.own;
    const mine = f.tenant_id === tenantId && f.channel_account_id === channelAccountId;
    if (!mine || f.kind !== 'raw') return null;
    const valid =
      f.v === RECORD_VERSION &&
      f.channel_kind === kind &&
      typeof f.append_id === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(f.append_id);
    return { id, appendId: valid ? f.append_id! : '' };
  }

  /** A durable rejection (joined by `raw_id` when the append id is missing), then the XACK. */
  private async park(raw: StreamEntryRef, code: 'replay_exhausted' | 'schema_mismatch') {
    const { writer } = this.o;
    if (raw.appendId === '') this.report(this.o.onError, new RawConsumerError('malformed_entry'));
    this.delivered.add(raw.id);
    await (
      await writer.admit(() =>
        raw.appendId === ''
          ? writer.appendMalformedRawRejection(raw.id)
          : writer.appendRejection(code, raw),
      )
    ).written;
    await this.complete(raw);
  }

  private async process(entries: RawStreamEntry[]): Promise<void> {
    const { client: c, ingress } = this.o;
    this.reportForeign(entries);
    const others: string[] = [];
    for (const entry of entries) {
      this.readThrough = max(entry.id, this.readThrough);
      const raw = this.ownRaw(entry);
      if (!raw) others.push(entry.id);
      if (!raw || this.phase !== 'recovering') continue;
      this.delivered.add(raw.id);
      const bad = raw.appendId === ''; // corrupt: rejected, never replayed
      if (bad || (await c.attempt(this.attemptsKey, raw.id)) > this.o.maxAttempts) {
        await this.park(raw, bad ? 'schema_mismatch' : 'replay_exhausted');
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
      const max = this.o.maxTracked; // backpressure, unless completions wait for a read too
      const full = this.delivered.size >= max && this.early.size < max;
      if (!full && (await this.poll()) >= this.o.batch) continue;
      if (this.phase !== 'live') break;
      const timer = setTimeout(() => this.wake?.(), this.o.pollMs);
      await new Promise<void>((resolve) => (this.wake = resolve));
      clearTimeout(timer);
    }
  }

  /** One `>` read; resolves with the number of entries read. */
  private async poll(): Promise<number> {
    let entries: RawStreamEntry[];
    try {
      entries = await this.o.client.read(this.key, this.group, CONSUMER, this.o.batch);
      this.failingSince = null;
    } catch (err) {
      await this.readFailed(err);
      return 0;
    }
    this.reportForeign(entries);
    const done: string[] = [];
    const malformed: StreamEntryRef[] = [];
    for (const entry of entries) {
      // Sync after the read (a completion is in `early` or comes later); re-read: finished.
      const raw = this.ownRaw(entry);
      const reread = !later(entry.id, this.readThrough) && !this.delivered.has(entry.id);
      if (!raw || this.early.delete(entry.id) || reread) done.push(entry.id);
      else if (raw.appendId === '') malformed.push(raw);
      else this.delivered.add(entry.id);
    }
    for (const raw of malformed) await this.park(raw, 'schema_mismatch');
    for (const { id } of entries) this.readThrough = max(id, this.readThrough);
    for (const id of this.early) if (!later(id, this.readThrough)) this.early.delete(id);
    if (done.length > 0) await this.ack(done);
    return entries.length;
  }

  private reportForeign(entries: RawStreamEntry[]): void {
    if (
      entries.some(
        ({ fields: f }) =>
          f.tenant_id !== this.own.tenantId || f.channel_account_id !== this.own.channelAccountId,
      )
    ) {
      this.report(this.o.onError, new RawConsumerError('foreign_entry'));
    }
  }

  private async readFailed(err: unknown): Promise<void> {
    this.report(this.o.onError, err);
    if (this.phase !== 'live') return;
    const now = this.o.clock();
    this.failingSince ??= now;
    if (now - this.failingSince >= this.o.readFailureMs) {
      this.fail();
    } else if (err instanceof Error && err.message.startsWith('NOGROUP')) {
      // Never `$` (unread entries skipped): just before the oldest unfinished one read.
      let from = this.readThrough;
      for (const id of this.delivered) if (later(from, before(id))) from = before(id);
      await this.o.client.createGroup(this.key, this.group, from).then(
        (at) => void (this.readThrough = max(at, this.readThrough)),
        (e: unknown) => this.report(this.o.onError, e),
      );
    }
  }

  private fail(): void {
    if (this.phase === 'stopped') return; // once
    this.phase = 'stopped';
    this.report(this.o.onFatal, new RawConsumerError('tail_failed'));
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
      .catch(() => undefined);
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

// Witnesses live in the group, so destroying/recreating core also destroys its certification.
// Re-registration may restore one deleted marker from the surviving witness; an unknown existing
// group (including one created at $) is never certified retroactively or reset.
const REGISTER_SCRIPT = `
local made = redis.pcall('XGROUP', 'CREATE', KEYS[1], ARGV[2], '0', 'MKSTREAM')
local witness = ARGV[3] .. ':witness'
local certified = true
if type(made) == 'table' and made.err then
  if not string.find(made.err, 'BUSYGROUP', 1, true) then return redis.error_reply(made.err) end
  certified = false
  for _, consumer in ipairs(redis.call('XINFO', 'CONSUMERS', KEYS[1], ARGV[2])) do
    for i = 1, #consumer, 2 do
      if consumer[i] == 'name' and (consumer[i + 1] == ARGV[3] or consumer[i + 1] == witness) then
        certified = true
      end
    end
  end
end
if certified then
  redis.call('XGROUP', 'CREATECONSUMER', KEYS[1], ARGV[2], ARGV[3])
  redis.call('XGROUP', 'CREATECONSUMER', KEYS[1], ARGV[2], witness)
end
return redis.call('SADD', KEYS[2], ARGV[1])
`;

// Over ioredis on the writer's connection (nothing blocks). XCLAIM leaves trimmed entries out.
export function redisRawClient(
  redis: Redis,
  log: Pick<GatewayLogger, 'warn'> = createGatewayLogger('warn'),
): RawStreamClient {
  let legacyCheck: Promise<void> | undefined;
  const checkLegacy = async () => {
    // XLEN returns 0 for a missing key; never read payloads or alter S0 dev/test data.
    const count = await redis.xlen(ZALO_LEGACY_STREAM);
    if (count > 0) log.warn(GATEWAY_LOG.sessionError, { code: 'LEGACY_STREAM_NOT_EMPTY', count });
  };
  return {
    async register(indexKey, channelAccountId) {
      await (legacyCheck ??= checkLegacy());
      const key = zaloEventsStreamKey(channelAccountId);
      await redis.eval(
        REGISTER_SCRIPT,
        2,
        key,
        indexKey,
        channelAccountId.toLowerCase(),
        ZALO_CORE_GROUP,
        ZALO_CORE_BOOTSTRAP_CONSUMER,
      );
    },
    async createGroup(key, group, from) {
      try {
        await redis.xgroup('CREATE', key, group, from, 'MKSTREAM');
      } catch (err) {
        if (!(err instanceof Error && err.message.startsWith('BUSYGROUP'))) throw err;
      }
      const groups = (await redis.xinfo('GROUPS', key)) as unknown[][];
      const info = groups.find((g) => g[g.indexOf('name') + 1] === group) ?? [];
      return String(info[info.indexOf('last-delivered-id') + 1] ?? '0-0');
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
      const tx = redis.multi().xack(key, group, ...ids);
      const replies = await tx.hdel(attemptsKey, ...ids).exec();
      const failed = replies?.find(([err]) => err);
      if (!replies || failed) throw failed?.[0] ?? new Error('MULTI aborted');
    },
  };
}
