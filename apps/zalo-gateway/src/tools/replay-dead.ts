// Re-drive scoped dead-letter rejections through ingress normalizers; never sends to Zalo or deletes entries.
// Atomic append + marker is idempotent: replayed/already replayed, raw-only/still rejected, missing/dead/mismatched raw, non-replayable faults, invalid headers.
// Dev: TEST accounts only. Production runtime: node dist/tools/replay-dead.js --account <uuid> [--dry-run].
import {
  accountScopeSchema,
  inboundEventSchema,
  zaloEventsStreamKey,
  zaloPinnedKey,
  ZALO_DEAD_LETTER_STREAM,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';
import type { RawStreamEntry } from '../channel/raw-consumer.js';
import { Ingress, type EntryContext } from '../channel/ingest.js';
import { EchoCorrelator, type PendingSend, type SentIds } from '../channel/origin.js';
import { NORMALIZE_REJECTIONS } from '../channel/normalize.js';
import { GatewayConfigError, loadGatewayConfig, parseJson } from '../config.js';
import { isDirectRun } from '../entry.js';
import {
  connectRedis,
  EventStreamWriter,
  PARK_REJECTIONS,
  RECORD_VERSION,
  STREAM_ID,
  APPEND_ID,
  type DeadLetterCode,
  type RejectionCode,
} from '../stream.js';
export const REPLAY_MARKERS = 'zalo:events:dead:replayed';
export const replayRawMarker = (account: string, rawId: string, appendId: string) =>
  `raw:${account.toLowerCase()}:${rawId}:${appendId.toLowerCase()}`;
const CODES: ReadonlySet<string> = new Set([...NORMALIZE_REJECTIONS, ...PARK_REJECTIONS]);
export const APPEND_ONCE_SCRIPT = `
local done = redis.call('HGET', KEYS[2], ARGV[2])
if not done then done = redis.call('HGET', KEYS[2], ARGV[1]) end
if done and string.match(done, '^%d+%-%d+$') then
  redis.call('HSET', KEYS[2], ARGV[1], done, ARGV[2], done)
  return {done, 1}
end
local id = redis.call('XADD', KEYS[1], '*', unpack(ARGV, 3))
redis.call('HSET', KEYS[2], ARGV[1], id, ARGV[2], id)
return {id, 0}
`;
export interface DeadLetterClient {
  range(key: string, start: string, end: string, count: number): Promise<RawStreamEntry[]>;
  marker(markerKey: string, deadId: string): Promise<string | null>;
  appendOnce(
    streamKey: string,
    markerKey: string,
    deadId: string,
    fields: readonly string[],
  ): Promise<{ id: string; existing: boolean }>;
  unpin(accountId: string, rawId: string): Promise<void>;
}
export function redisDeadLetterClient(redis: Redis): DeadLetterClient {
  return {
    async range(key, start, end, count) {
      const reply: unknown = await redis.xrange(key, start, end, 'COUNT', count);
      if (!Array.isArray(reply)) throw new TypeError('invalid XRANGE reply');
      return reply.map((row: unknown) => {
        if (
          !Array.isArray(row) ||
          row.length !== 2 ||
          typeof row[0] !== 'string' ||
          !STREAM_ID.test(row[0]) ||
          !Array.isArray(row[1]) ||
          row[1].length % 2 ||
          !row[1].every((v: unknown) => typeof v === 'string')
        )
          throw new TypeError('invalid XRANGE entry');
        const fields: Record<string, string> = Object.create(null) as Record<string, string>;
        const values = row[1] as string[];
        for (let i = 0; i < values.length; i += 2) fields[values[i]!] = values[i + 1]!;
        return { id: row[0], fields };
      });
    },
    async marker(key, id) {
      const value: unknown = await redis.hget(key, id);
      if (value !== null && typeof value !== 'string') throw new TypeError('invalid HGET reply');
      return value;
    },
    async appendOnce(key, markers, deadId, fields) {
      const field = (name: string) => fields[fields.indexOf(name) + 1] ?? '';
      if (
        zaloEventsStreamKey(field('channel_account_id')) !== key ||
        !STREAM_ID.test(field('raw_id')) ||
        !APPEND_ID.test(field('raw_append_id'))
      )
        throw new TypeError('invalid replay reference');
      const reply: unknown = await redis.eval(
        APPEND_ONCE_SCRIPT,
        2,
        key,
        markers,
        deadId,
        replayRawMarker(field('channel_account_id'), field('raw_id'), field('raw_append_id')),
        ...fields,
      );
      if (
        !Array.isArray(reply) ||
        reply.length !== 2 ||
        typeof reply[0] !== 'string' ||
        !STREAM_ID.test(reply[0]) ||
        (reply[1] !== 0 && reply[1] !== 1)
      )
        throw new TypeError('invalid replay reply');
      return { id: reply[0], existing: reply[1] === 1 };
    },
    async unpin(accountId, rawId) {
      const count = await redis.zrem(zaloPinnedKey(accountId), rawId);
      if (count !== 0 && count !== 1) throw new TypeError('invalid ZREM reply');
    },
  };
}
export type ReplayOutcome =
  | 'replayed'
  | 'already_replayed'
  | 'raw_only'
  | 'still_rejected'
  | 'raw_missing'
  | 'raw_dead_lettered'
  | 'raw_mismatch'
  | 'not_replayable'
  | 'invalid_entry'
  | 'cannot_replay_missing_self'
  | 'skipped_unknown_id';
export interface ReplayResult {
  deadId: string;
  outcome: ReplayOutcome;
  code?: RejectionCode | DeadLetterCode;
  eventId?: string;
}
export type ReplayResults = ReplayResult[] & { nextCursor?: string };
export const MAX_SCAN = 10_000;
const PROCESSED = new Set<ReplayOutcome>([
  'replayed',
  'still_rejected',
  'raw_only',
  'cannot_replay_missing_self',
]);
export interface ReplayOptions {
  channelAccountId: string;
  ids?: string[];
  after?: string;
  codes?: string[];
  limit?: number;
  dryRun?: boolean;
  deadLetterKey?: string;
  markerKey?: string;
  now?: () => Date;
  /** Trusted session account.selfUid, the same source used by SessionWorker's Ingress. */
  selfUid?: string | null;
  /** Trusted send notifications restored by the caller; never inferred from raw payload. */
  sends?: { send: PendingSend; ids: SentIds; echoFirst?: boolean }[];
}
const validList = (value: unknown, test: (item: unknown) => boolean, max = 1000) =>
  value === undefined || (Array.isArray(value) && value.length <= max && value.every(test));
function validate(options: ReplayOptions): string {
  const key = zaloEventsStreamKey(options.channelAccountId);
  if (options.ids !== undefined && options.after !== undefined)
    throw new TypeError('id selection cannot use a cursor');
  if (
    options.after !== undefined &&
    (typeof options.after !== 'string' || !STREAM_ID.test(options.after))
  )
    throw new TypeError('invalid cursor');
  if (!accountScopeSchema.shape.selfUid.safeParse(options.selfUid).success)
    throw new TypeError('invalid self uid');
  if (options.sends !== undefined && (!Array.isArray(options.sends) || options.sends.length > 1000))
    throw new TypeError('invalid sends');
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('invalid limit');
  if (!validList(options.ids, (id) => typeof id === 'string' && STREAM_ID.test(id)))
    throw new TypeError('invalid ids');
  if (!validList(options.codes, (code) => typeof code === 'string' && CODES.has(code), Infinity))
    throw new TypeError('invalid codes');
  if (options.dryRun !== undefined && typeof options.dryRun !== 'boolean')
    throw new TypeError('invalid dryRun');
  for (const value of [options.deadLetterKey, options.markerKey])
    if (value !== undefined && (typeof value !== 'string' || !value.length || value === key))
      throw new TypeError('invalid key');
  if (options.now !== undefined && typeof options.now !== 'function')
    throw new TypeError('invalid clock');
  if ((options.markerKey ?? REPLAY_MARKERS) === (options.deadLetterKey ?? ZALO_DEAD_LETTER_STREAM))
    throw new TypeError('invalid key');
  return key;
}
const exactIso = (value: string | undefined): string | undefined => {
  const ms = value === undefined ? NaN : Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? value : undefined;
};
export async function replayDeadLetters(
  client: DeadLetterClient,
  options: ReplayOptions,
): Promise<ReplayResults> {
  const key = validate(options);
  const account = options.channelAccountId.toLowerCase();
  const dead = options.deadLetterKey ?? ZALO_DEAD_LETTER_STREAM;
  const markers = options.markerKey ?? REPLAY_MARKERS;
  const results: ReplayResults = [];
  async function replay(entry: RawStreamEntry): Promise<ReplayResult> {
    const f = entry.fields;
    const result = (outcome: ReplayOutcome, extra: Partial<ReplayResult> = {}): ReplayResult => ({
      deadId: entry.id,
      outcome,
      ...extra,
    });
    const scope = accountScopeSchema.safeParse({
      tenantId: f.tenant_id,
      channelAccountId: account,
      kind: f.channel_kind,
      selfUid: options.selfUid ?? null,
    });
    if (
      !STREAM_ID.test(entry.id) ||
      f.v !== RECORD_VERSION ||
      !scope.success ||
      !['raw', 'event', 'rejection'].includes(f.kind ?? '')
    )
      return result('invalid_entry');
    if (f.kind !== 'rejection')
      return result('not_replayable', {
        code:
          f.error_code === 'unserializable' || f.error_code === 'invalid_event'
            ? f.error_code
            : undefined,
      });
    if (f.raw_dead_id !== undefined) return result('raw_dead_lettered');
    const { raw_id: rawId, raw_append_id: appendId } = f;
    if (!rawId || !STREAM_ID.test(rawId) || !appendId || !APPEND_ID.test(appendId))
      return result('invalid_entry');
    const rawMarker = replayRawMarker(account, rawId, appendId);
    const marker = await client.marker(markers, rawMarker);
    if (marker !== null && STREAM_ID.test(marker)) {
      if (!options.dryRun) await client.unpin(account, rawId);
      return result('already_replayed', { eventId: marker });
    }
    const raw = (await client.range(key, rawId, rawId, 1))[0];
    if (!raw) return result('raw_missing');
    const r = raw.fields;
    if (
      r.v !== RECORD_VERSION ||
      r.tenant_id !== f.tenant_id ||
      r.channel_account_id !== account ||
      r.kind !== 'raw' ||
      r.channel_kind !== f.channel_kind ||
      r.append_id !== appendId
    )
      return result('raw_mismatch');
    const at = exactIso(r.appended_at) ?? (options.now ?? (() => new Date()))().toISOString();
    const rawRef = { id: rawId, appendId };
    let existing = false;
    let outcome: ReplayResult = result('raw_only');
    const writer = new EventStreamWriter(
      {
        async xadd(target, fields) {
          if (target !== key) throw new TypeError('invalid replay destination');
          const appended = await client.appendOnce(target, markers, entry.id, fields);
          existing = appended.existing;
          return appended.id;
        },
      },
      scope.data,
      { key, deadLetterKey: dead },
    );
    const ingress = new Ingress({
      scope: scope.data,
      correlator: new EchoCorrelator<EntryContext>(),
      writer: {
        maxStallMs: writer.maxStallMs,
        // One stored raw per ingress: rejected/raw-only outputs never enter the durable queue.
        admit: async (produce) => ({ written: produce() }),
        appendRaw: async () => {
          throw new TypeError('replay must not append raw');
        },
        appendRejection: async (code) => {
          outcome =
            code === 'missing_self_flag'
              ? result('cannot_replay_missing_self')
              : result('still_rejected', { code });
          return { ...rawRef, kind: 'rejection' as const };
        },
        appendEvent: async (event, ref) => {
          const parsed = inboundEventSchema.safeParse(event);
          if (!parsed.success) {
            outcome = result('still_rejected', { code: 'invalid_event' });
            return rawRef;
          }
          if (options.dryRun) {
            outcome = result('replayed');
            return rawRef;
          }
          const appended = await writer.appendEvent(parsed.data, ref);
          outcome = result(existing ? 'already_replayed' : 'replayed', { eventId: appended.id });
          return appended;
        },
      },
      onComplete: () => {},
      onFatal: () => {}, // replay/drain reject with the same failure; no diagnostic payload is logged
      now: () => new Date(at),
    });
    try {
      for (const { send, ids, echoFirst } of options.sends ?? []) {
        await ingress.sendStarted(send);
        if (!echoFirst) await ingress.sendCompleted(send, ids);
      }
      const pending = ingress.replay(rawRef, parseJson(r.payload ?? ''), at);
      for (const { send, ids, echoFirst } of options.sends ?? []) {
        if (echoFirst) await ingress.sendCompleted(send, ids);
      }
      await ingress.drain();
      await pending;
    } finally {
      await writer.close();
    }
    if (!options.dryRun && outcome.eventId) await client.unpin(account, rawId);
    return outcome;
  }
  let last = options.after;
  let processed = 0;
  let scanned = 0;
  const selected = (entry: RawStreamEntry) =>
    entry.fields.channel_account_id === account &&
    (!options.codes ||
      (entry.fields.kind === 'rejection' &&
        options.codes.includes(entry.fields.rejection_code ?? '')));
  // Explicit selections are bounded to 1000 ids and all receive a result, including misses.
  if (options.ids) {
    for (const id of options.ids) {
      const entry = (await client.range(dead, id, id, 1))[0];
      results.push(
        entry && selected(entry)
          ? await replay(entry)
          : { deadId: id, outcome: 'skipped_unknown_id' },
      );
    }
    return results;
  }
  while (processed < (options.limit ?? 100) && scanned < MAX_SCAN) {
    const count = Math.min(100, MAX_SCAN - scanned);
    const entries = await client.range(dead, last ? `(${last}` : '-', '+', count);
    if (!entries.length) break;
    for (const entry of entries) {
      last = entry.id;
      scanned++;
      if (selected(entry)) {
        const result = await replay(entry);
        results.push(result);
        if (PROCESSED.has(result.outcome)) processed++;
      }
      if (processed >= (options.limit ?? 100) || scanned >= MAX_SCAN) break;
    }
    if (entries.length < count && last === entries.at(-1)!.id) break;
  }
  // A single lookahead reports a continuation only when the dead stream has more entries.
  if (
    last &&
    (processed >= (options.limit ?? 100) || scanned >= MAX_SCAN) &&
    (await client.range(dead, `(${last}`, '+', 1)).length
  ) {
    Object.defineProperty(results, 'nextCursor', { value: last, enumerable: false });
  }
  return results;
}
export function formatResults(results: ReplayResults): string[] {
  const summary: Partial<Record<ReplayOutcome, number>> = {};
  for (const { outcome } of results) summary[outcome] = (summary[outcome] ?? 0) + 1;
  const lines = results.map(({ deadId, outcome, code, eventId }) =>
    JSON.stringify({ deadId, outcome, code, eventId }),
  );
  return [
    ...lines,
    JSON.stringify({ summary, ...(results.nextCursor ? { nextCursor: results.nextCursor } : {}) }),
  ];
}
const USAGE =
  'Usage: replay-dead --account <uuid> [--id <dead id>]... [--code <code>]... [--limit <1-1000>] [--after <dead id>] [--self-uid <uid>] [--dry-run]';
export function parseReplayArgs(args: readonly string[]): ReplayOptions {
  const options: ReplayOptions = { channelAccountId: '' };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (!['--account', '--id', '--code', '--limit', '--after', '--self-uid'].includes(flag ?? ''))
      throw new TypeError();
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new TypeError();
    if (flag === '--account') options.channelAccountId = value;
    if (flag === '--id') (options.ids ??= []).push(value);
    if (flag === '--code') (options.codes ??= []).push(value);
    if (flag === '--after') options.after = value;
    if (flag === '--self-uid') options.selfUid = value;
    if (flag === '--limit') {
      if (!/^\d+$/.test(value)) throw new TypeError();
      options.limit = Number(value);
    }
  }
  validate(options);
  return options;
}
export const replayExitCode = (results: ReplayResults): number =>
  results.some((result) => result.outcome === 'skipped_unknown_id') ? 3 : 0;
async function cli(): Promise<number> {
  let options: ReplayOptions;
  try {
    options = parseReplayArgs(process.argv.slice(2));
  } catch {
    // eslint-disable-next-line output/no-process-write -- operator CLI usage only; fixed text, no supplied arguments
    process.stderr.write(`${USAGE}\n`);
    return 64;
  }
  const config = loadGatewayConfig();
  let redis;
  try {
    redis = await connectRedis(config.redis);
  } catch {
    // eslint-disable-next-line output/no-process-write -- operator CLI status only; fixed code, no connection details
    process.stderr.write('replay-dead: Redis unavailable\n');
    return 2;
  }
  try {
    const results = await replayDeadLetters(redisDeadLetterClient(redis), options);
    for (const line of formatResults(results)) {
      // eslint-disable-next-line output/no-process-write -- operator CLI results only; ids, stable codes, counts and cursor
      process.stdout.write(`${line}\n`);
    }
    return replayExitCode(results);
  } finally {
    await redis.quit();
  }
}
if (isDirectRun(process.argv[1], import.meta.url)) {
  void cli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      if (error instanceof GatewayConfigError) {
        // eslint-disable-next-line output/no-process-write -- operator CLI config diagnostic; GatewayConfigError names variables, never values
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 78;
        return;
      }
      const name = [TypeError, RangeError].find((type) => error instanceof type)?.name ?? 'Error';
      // eslint-disable-next-line output/no-process-write -- operator CLI failure only; allowlisted error name, no error message
      process.stderr.write(`replay-dead: failed (${name})\n`);
      process.exitCode = 6;
    });
}
