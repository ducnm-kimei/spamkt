import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import {
  ZALO_CORE_DEAD_LETTER_STREAM,
  ZALO_CORE_GROUP,
  ZALO_RECORD_VERSION,
  ZALO_STREAM_INDEX,
  zaloCoreAttemptsKey,
  zaloEventsStreamKey,
  zaloPinnedKey,
  parseZaloEventsStreamKey,
  type CoreDeadLetterCode,
} from '@spamkt/shared';
import { parseStreamRecord, type StreamRecord } from './stream-record.js';
import { DbAccessError, sqlStateOf } from '../../../platform/db/index.js';

export function retryOutcome(error: unknown): Extract<IngestOutcome, { kind: 'retry' }> {
  const state = sqlStateOf(error);
  if (state !== undefined) {
    const infrastructure = /^(08|53|57P)/.test(state) || state === '40001' || state === '40P01';
    return { kind: 'retry', code: infrastructure ? `DB_${state}` : 'PROCESS_FAILED' };
  }
  if (error instanceof DbAccessError) return { kind: 'retry', code: error.code };
  const outer = error as { code?: unknown; message?: unknown; cause?: unknown } | null;
  const e = (outer?.cause ?? outer) as { code?: unknown; message?: unknown; name?: unknown } | null;
  // An outbox failure without a SQLSTATE is unexplained, not proof of an outage.
  if (outer?.code === 'CHAT_EVENT_DB_FAILED' || e?.code === 'CHAT_EVENT_DB_FAILED')
    return { kind: 'retry', code: 'PROCESS_FAILED' };
  const infrastructure =
    /^(DB_POOL|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND)$/.test(String(e?.code)) ||
    /^(ReplyError|MaxRetriesPerRequestError)$/.test(String(e?.name)) ||
    /connection.*(timeout|terminated|closed)|timeout.*(connection|connect)|pool.*(timeout|closed)|redis/i.test(
      String(e?.message),
    );
  return { kind: 'retry', code: infrastructure ? 'DB_UNAVAILABLE' : 'PROCESS_FAILED' };
}

export type IngestOutcome =
  { kind: 'ack' } | { kind: 'retry'; code: string } | { kind: 'dead'; code: CoreDeadLetterCode };
const DEFAULTS = {
  indexKey: ZALO_STREAM_INDEX,
  deadLetterKey: ZALO_CORE_DEAD_LETTER_STREAM,
  group: ZALO_CORE_GROUP,
  consumer: `core:${hostname()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')}`,
  discoverMs: 10_000,
  batch: 20,
  blockMs: 1_000,
  claimIdleMs: 30_000,
  maxAttempts: 5,
  concurrency: 4,
  /** How often (own timer, off the ingest loop) removed, fully consumed accounts leave the index
   * and pruned ones that got new entries come back (with `removedAccounts`). */
  pruneMs: 600_000,
};
export type CoreConsumerOptions = Partial<typeof DEFAULTS>;
const INGEST_LOG_SPEC = {
  service: 'ingest',
  messages: [
    'ingest.started',
    'ingest.stopped',
    'ingest.retry',
    'ingest.dead_lettered',
    'ingest.group_missing',
    'ingest.redis_error',
    'ingest.stream_unindexed',
    'ingest.stream_reindexed',
    'ingest.prune_failed',
    'ingest.dead_letters',
  ] as const,
  fields: {
    channelAccountId: 'uuid',
    code: 'code',
    count: 'count',
    added: { int: [0, 99_999_999] },
    err: 'err',
  },
} as const;
type IngestMessage = (typeof INGEST_LOG_SPEC.messages)[number];
type LogFields = { [K in keyof typeof INGEST_LOG_SPEC.fields]?: unknown };
export const createIngestLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<IngestMessage, LogFields>(level, destination, INGEST_LOG_SPEC);
type IngestLogger = ReturnType<typeof createIngestLogger>;
type Entry = [id: string, fields: string[] | null];
type Read = [key: string, entries: Entry[]][] | null;
type ReadArgs = ['GROUP', string, string, 'COUNT', number];
const uuid = z.uuid();
const missingGroup = (err: unknown) => err instanceof Error && /^NOGROUP\b/.test(err.message);
const PIN_DEAD_SCRIPT = `
if #redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[2], ARGV[2], 1) == 0 then return 0 end
redis.call('ZADD', KEYS[2], ARGV[3], ARGV[2])
redis.call('XADD', KEYS[3], '*', unpack(ARGV, 4))
redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
redis.call('HDEL', KEYS[4], ARGV[2])
return 1
`;
// Invariant 4: the index entry goes only while the core group has read every entry the stream
// ever got (last-delivered-id = last-generated-id) and holds none pending; checked and removed in
// one script, so no read or ack interleaves. Removal records that last id in the pruned hash
// (KEYS[3]). ARGV[3] '1' removes, '0' only checks. 1 = drained.
const DRAINED_SCRIPT = `
local stream = redis.pcall('XINFO', 'STREAM', KEYS[1])
if type(stream) ~= 'table' or stream.err then return 0 end
local last
for i = 1, #stream, 2 do if stream[i] == 'last-generated-id' then last = stream[i + 1] end end
for _, g in ipairs(redis.call('XINFO', 'GROUPS', KEYS[1])) do
  local f = {}
  for i = 1, #g, 2 do f[g[i]] = g[i + 1] end
  if f['name'] == ARGV[2] then
    if f['pending'] ~= 0 or f['last-delivered-id'] ~= last then return 0 end
    if ARGV[3] == '1' then
      redis.call('SREM', KEYS[2], ARGV[1])
      redis.call('HSET', KEYS[3], ARGV[1], last)
    end
    return 1
  end
end
return 0
`;
// A pruned stream that got any entry since (a still running or restarted child; the gateway
// registers only when a child starts) goes back into the index: never stranded, at most one prune
// period late. Indexed again by the gateway, or stream gone: the record is dropped. 1 = re-added.
const REVIVE_SCRIPT = `
local pruned = redis.call('HGET', KEYS[3], ARGV[1])
if not pruned then return 0 end
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then redis.call('HDEL', KEYS[3], ARGV[1]) return 0 end
local stream = redis.pcall('XINFO', 'STREAM', KEYS[1])
if type(stream) ~= 'table' or stream.err then redis.call('HDEL', KEYS[3], ARGV[1]) return 0 end
for i = 1, #stream, 2 do
  if stream[i] == 'last-generated-id' and stream[i + 1] ~= pruned then
    redis.call('SADD', KEYS[2], ARGV[1])
    redis.call('HDEL', KEYS[3], ARGV[1])
    return 1
  end
end
return 0
`;
class CoreConsumerError extends Error {
  constructor(readonly code: 'CORE_CONSUMER_STATE' | 'CORE_ACK_FAILED') {
    super(code);
  }
}
export class CoreStreamConsumer {
  private readonly o: Required<CoreConsumerOptions>;
  private readonly reader: Redis;
  private readonly writer: Redis;
  private phase: 'idle' | 'running' | 'stopped' = 'idle';
  private loop: Promise<void> | undefined;
  private closing: Promise<void> | undefined;
  private keys = new Set<string>();
  private readonly warned = new Map<string, number>();
  private readonly cursors = new Map<string, string>();
  private discoveredAt = 0;
  private pruneTimer: NodeJS.Timeout | undefined;
  private pruning: Promise<void> | undefined;
  private progressed = false;
  constructor(
    private readonly input: {
      connect: () => Redis;
      process: (record: StreamRecord) => Promise<IngestOutcome>;
      /** Which of these accounts of the tenant are removed for good (past any child shutdown). */
      removedAccounts?: (tenantId: string, ids: string[]) => Promise<Set<string>>;
      logger: IngestLogger;
      options?: CoreConsumerOptions;
    },
  ) {
    this.o = { ...DEFAULTS, ...input.options };
    for (const [name, value] of Object.entries(this.o)) {
      const numeric = !['indexKey', 'deadLetterKey', 'group', 'consumer'].includes(name);
      const valid = numeric
        ? Number.isSafeInteger(value) && Number(value) > 0
        : typeof value === 'string' && !!value;
      if (!valid) throw new RangeError(name);
    }
    if (this.o.consumer.startsWith('gateway:')) throw new RangeError('consumer');
    this.reader = input.connect();
    this.reader.on('error', (err: unknown) => this.redisError(err));
    // ioredis reads this option when queuing a command. Leave enough time for BLOCK to expire.
    if (this.reader.options.commandTimeout !== undefined) {
      this.reader.options.commandTimeout = Math.max(
        this.reader.options.commandTimeout,
        this.o.blockMs + 1_000,
      );
    }
    this.writer = input.connect();
    this.writer.on('error', (err: unknown) => this.redisError(err));
  }
  start(): void {
    if (this.phase !== 'idle') throw new CoreConsumerError('CORE_CONSUMER_STATE');
    this.phase = 'running';
    this.input.logger.info('ingest.started');
    this.loop = this.run();
    if (this.input.removedAccounts) {
      const tick = () =>
        void (this.pruning ??= this.prune().finally(() => (this.pruning = undefined)));
      this.pruneTimer = setInterval(tick, this.o.pruneMs).unref();
    }
  }
  stop(): Promise<void> {
    this.phase = 'stopped';
    return (this.closing ??= (async () => {
      clearInterval(this.pruneTimer);
      await Promise.all([this.loop, this.pruning]);
      const results = await Promise.allSettled([this.reader.quit(), this.writer.quit()]);
      this.reader.disconnect();
      this.writer.disconnect();
      this.input.logger.info('ingest.stopped');
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    })());
  }
  private redisError(err: unknown, key?: string): void {
    this.input.logger.error('ingest.redis_error', {
      err,
      channelAccountId: key ? parseZaloEventsStreamKey(key) : undefined,
    });
  }
  private async guard<T>(work: () => Promise<T>, key?: string): Promise<T | undefined> {
    try {
      return await work();
    } catch (err) {
      if (missingGroup(err)) {
        await this.dropMissing().catch((failure: unknown) => this.redisError(failure, key));
      } else this.redisError(err, key);
      return undefined;
    }
  }
  private async dropMissing(): Promise<void> {
    for (const key of this.keys) {
      let groups: unknown;
      try {
        groups = await this.writer.xinfo('GROUPS', key);
      } catch (err) {
        if (!(err instanceof Error && /^ERR no such key\b/.test(err.message))) throw err;
        groups = [];
      }
      if ((groups as string[][]).some((g) => g[g.indexOf('name') + 1] === this.o.group)) continue;
      this.keys.delete(key);
      if (Date.now() - (this.warned.get(key) ?? -Infinity) < 3_600_000) continue;
      this.warned.set(key, Date.now());
      this.input.logger.warn('ingest.group_missing', {
        code: 'CORE_GROUP_MISSING',
        channelAccountId: parseZaloEventsStreamKey(key),
      });
    }
  }
  private get readArgs(): ReadArgs {
    return ['GROUP', this.o.group, this.o.consumer, 'COUNT', this.o.batch];
  }
  private async discover(): Promise<void> {
    const accounts = await this.writer.smembers(this.o.indexKey);
    const previous = this.keys;
    this.keys = new Set(
      accounts
        .filter((id) => id === id.toLowerCase() && uuid.safeParse(id).success)
        .map(zaloEventsStreamKey),
    );
    this.discoveredAt = Date.now();
    const added = [...this.keys].filter((key) => !previous.has(key));
    await this.parallel(added, async (key) => {
      await this.guard(async () => {
        let after = '0';
        while (this.phase === 'running' && this.keys.has(key)) {
          const args = [...this.readArgs, 'STREAMS', key, after] as const;
          const reply = (await this.writer.xreadgroup(...args)) as Read;
          const entries = reply?.[0]?.[1] ?? [];
          if (!entries.length) break;
          after = entries.at(-1)![0];
          await this.entries(key, entries);
        }
      }, key);
    });
  }
  private get prunedKey(): string {
    return `${this.o.indexKey}:pruned`;
  }
  /** On its own timer, never inside the ingest loop. Re-adds pruned streams that got entries,
   * then drops removed accounts whose stream the core group consumed to the end (SREM only: the
   * stream, its pins and dead letters stay): Redis checks pipelined, one DB query per tenant. */
  private async prune(): Promise<void> {
    const removedAccounts = this.input.removedAccounts!;
    const { indexKey, group } = this.o;
    const keysOf = (id: string) => [zaloEventsStreamKey(id), indexKey, this.prunedKey] as const;
    try {
      const pruned = (await this.writer.hkeys(this.prunedKey)).filter(
        (id) => id === id.toLowerCase() && uuid.safeParse(id).success,
      );
      const revive = this.writer.pipeline();
      for (const id of pruned) revive.eval(REVIVE_SCRIPT, 3, ...keysOf(id), id);
      for (const [i, [err, revived]] of ((await revive.exec()) ?? []).entries()) {
        if (err) throw err;
        if (revived === 1)
          this.input.logger.warn('ingest.stream_reindexed', { channelAccountId: pruned[i] });
      }
      const ids = [...this.keys].map((key) => parseZaloEventsStreamKey(key)!);
      const check = this.writer.pipeline();
      for (const id of ids) check.eval(DRAINED_SCRIPT, 3, ...keysOf(id), id, group, '0');
      const drained = ((await check.exec()) ?? []).flatMap(([err, ok], i) => {
        if (err) throw err;
        return ok === 1 ? [ids[i]!] : [];
      });
      if (drained.length === 0) return;
      const newest = this.writer.pipeline();
      for (const id of drained) newest.xrevrange(zaloEventsStreamKey(id), '+', '-', 'COUNT', 1);
      // The tenant to look each account up in: its newest entry's claim, checked under RLS.
      const byTenant = new Map<string, string[]>();
      for (const [i, [err, rows]] of ((await newest.exec()) ?? []).entries()) {
        if (err) throw err;
        const fields = (rows as Entry[])[0]?.[1] ?? [];
        const at = fields.findIndex((f, j) => j % 2 === 0 && f === 'tenant_id');
        const tenant = at < 0 ? undefined : fields[at + 1]?.toLowerCase();
        if (tenant && uuid.safeParse(tenant).success)
          byTenant.set(tenant, [...(byTenant.get(tenant) ?? []), drained[i]!]);
      }
      for (const [tenant, candidates] of byTenant) {
        if (this.phase !== 'running') return;
        for (const id of await removedAccounts(tenant, candidates)) {
          if (!candidates.includes(id)) continue;
          if ((await this.writer.eval(DRAINED_SCRIPT, 3, ...keysOf(id), id, group, '1')) !== 1)
            continue;
          this.keys.delete(zaloEventsStreamKey(id));
          this.cursors.delete(zaloEventsStreamKey(id));
          this.input.logger.info('ingest.stream_unindexed', { channelAccountId: id });
        }
      }
    } catch (err) {
      this.input.logger.warn('ingest.prune_failed', { err });
    }
  }
  private async run(): Promise<void> {
    while (this.phase === 'running') {
      this.progressed = false;
      await this.guard(async () => {
        if (Date.now() - this.discoveredAt >= this.o.discoverMs) await this.discover();
        await this.parallel([...this.keys], async (key) => {
          await this.guard(async () => {
            const { group, consumer, claimIdleMs, batch } = this.o;
            const cursor = this.cursors.get(key) ?? '0-0';
            const args = [key, group, consumer, claimIdleMs, cursor, 'COUNT', batch] as const;
            const reply = (await this.writer.xautoclaim(...args)) as [string, Entry[], string[]];
            this.cursors.set(key, reply[0]);
            this.progressed ||= (reply[2]?.length ?? 0) > 0;
            for (const id of reply[2] ?? []) await this.ack(key, id);
            await this.entries(key, reply[1]);
          }, key);
        });
        const keys = [...this.keys];
        if (!keys.length || this.phase !== 'running') return;
        const streams = [...keys, ...keys.map(() => '>')];
        const args = [...this.readArgs, 'BLOCK', this.o.blockMs, 'STREAMS', ...streams] as const;
        const reply = await this.guard(async () => (await this.reader.xreadgroup(...args)) as Read);
        await this.parallel(reply ?? [], async ([key, entries]) => {
          await this.guard(() => this.entries(key, entries), key);
        });
      });
      if (!this.progressed && this.phase === 'running')
        await sleep(Math.min(this.o.blockMs, this.o.discoverMs, 100));
    }
  }
  private async parallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
    const queue = [...items];
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(items.length, this.o.concurrency) }, async () => {
        while (queue.length && this.phase === 'running') await work(queue.shift()!);
      }),
    );
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
  private async entries(key: string, entries: Entry[]): Promise<void> {
    this.progressed ||= entries.length > 0;
    entries.sort(([a], [b]) => {
      const [am, as] = a.split('-').map(BigInt);
      const [bm, bs] = b.split('-').map(BigInt);
      return am! < bm! ? -1 : am! > bm! ? 1 : as! < bs! ? -1 : as! > bs! ? 1 : 0;
    });
    for (const [id, fields] of entries) {
      if (this.phase !== 'running') break;
      if (fields === null) {
        await this.ack(key, id);
        continue;
      }
      const account = parseZaloEventsStreamKey(key)!;
      let attempts = Number((await this.writer.hget(zaloCoreAttemptsKey(account), id)) ?? 0);
      const parsed = parseStreamRecord(key, id, fields);
      let outcome: IngestOutcome;
      let failure: unknown;
      if (!parsed.ok) outcome = { kind: 'dead', code: parsed.code };
      else {
        try {
          outcome = await this.input.process(parsed.record);
        } catch (err) {
          failure = err;
          outcome = retryOutcome(err);
        }
      }
      // Only an unexplained processor failure spends the poison-record budget. Redis failures
      // before/after processing cannot increment it; DB outages leave the entry pending indefinitely.
      if (outcome.kind === 'retry' && outcome.code === 'PROCESS_FAILED') {
        attempts = await this.writer.hincrby(zaloCoreAttemptsKey(account), id, 1);
        if (attempts >= this.o.maxAttempts) outcome = { kind: 'dead', code: 'attempts_exhausted' };
      }
      if (outcome.kind === 'ack') await this.ack(key, id);
      else if (outcome.kind === 'retry')
        this.input.logger.write(failure === undefined ? 'warn' : 'error', 'ingest.retry', {
          code: outcome.code,
          channelAccountId: account,
          err: failure,
        });
      else {
        const tenant = parsed.ok ? parsed.record.tenantId : parsed.claimedTenantId;
        const keys = [key, zaloPinnedKey(account), this.o.deadLetterKey];
        keys.push(zaloCoreAttemptsKey(account));
        const written = await this.writer.eval(
          PIN_DEAD_SCRIPT,
          4,
          ...keys,
          this.o.group,
          id,
          id.split('-')[0]!,
          ...['v', ZALO_RECORD_VERSION, 'kind', 'core', 'source_stream', key, 'source_id', id],
          ...['error_code', outcome.code, 'attempts', String(attempts)],
          ...['channel_account_id', account],
          ...(tenant ? ['claimed_tenant_id', tenant] : []),
          'dead_at',
          new Date().toISOString(),
        );
        if (written === 1)
          this.input.logger.warn('ingest.dead_lettered', {
            code: outcome.code.toUpperCase(),
            channelAccountId: account,
            count: attempts,
          });
      }
    }
  }
  private async ack(key: string, id: string): Promise<void> {
    const result = await this.writer
      .multi()
      .xack(key, this.o.group, id)
      .hdel(zaloCoreAttemptsKey(parseZaloEventsStreamKey(key)!), id)
      .exec();
    if (!result || result.some(([err]) => err)) throw new CoreConsumerError('CORE_ACK_FAILED');
  }
}
