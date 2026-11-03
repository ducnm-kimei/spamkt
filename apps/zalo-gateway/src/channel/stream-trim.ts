import {
  zaloEventsStreamKey,
  zaloGatewayGroup,
  ZALO_CORE_GROUP,
  zaloPinnedKey,
  parseZaloEventsStreamKey,
  ZALO_CORE_BOOTSTRAP_CONSUMER,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { systemScheduler, type Scheduler } from '../session/lifecycle.js';
import { MAX_TIMEOUT_MS } from '../stall.js';
import { positiveInt } from '../stream.js';

export const TRIM_EVERY_MS = 60_000;
export const DEFAULT_DEAD_PIN_MAX_MS = 168 * 3_600_000;
const TRIM_REASONS = [
  'ok',
  'no_stream',
  'missing_group',
  'zero_bound',
  'pinned',
  'uncertified_core',
  'unknown_progress',
] as const;
/** Work caps per tick; approximate trimming may retain one partial Redis macro node. */
export const TRIM_LIMIT = 1000;

// Protect pending/unread entries and unexpired dead-letter pins. Unknown group progress disables
// trimming. Core must carry the registration marker proving the gateway created it at 0.
// Keep last-delivered itself: conservative, no 64-bit seq increment.
// Atomic inspection + trim prevents a group being recreated behind the bound between commands.
export const TRIM_SCRIPT = `
local key = KEYS[1]
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
-- Pin lifetime is measured from raw id milliseconds, not dead-letter creation/retry time.
local pin_cutoff = now - tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', '(' .. string.format('%.0f', pin_cutoff))
if redis.call('EXISTS', key) == 0 then return {0, 'no_stream', false} end
local groups = redis.call('XINFO', 'GROUPS', key)
local names = {}
local bounds = {}
local blocked = false
for _, group in ipairs(groups) do
  local name, last, read, lag, consumers
  for i = 1, #group, 2 do
    if group[i] == 'name' then name = group[i + 1] end
    if group[i] == 'last-delivered-id' then last = group[i + 1] end
    if group[i] == 'entries-read' then read = group[i + 1] end
    if group[i] == 'lag' then lag = group[i + 1] end
    if group[i] == 'consumers' then consumers = group[i + 1] end
  end
  names[name] = true
  if name == '${ZALO_CORE_GROUP}' then
    local proven = false
    for _, consumer in ipairs(redis.call('XINFO', 'CONSUMERS', key, name)) do
      for i = 1, #consumer, 2 do
        if consumer[i] == 'name' and consumer[i + 1] == '${ZALO_CORE_BOOTSTRAP_CONSUMER}' then proven = true end
      end
    end
    if not proven then
      bounds[#bounds + 1] = '0-0'
      blocked = 'uncertified_core'
    end
  end
  local pending = redis.call('XPENDING', key, name)
  bounds[#bounds + 1] = pending[1] > 0 and pending[2] or last
  if type(read) ~= 'number' or read < 0 or type(lag) ~= 'number' or lag < 0 or not consumers or consumers == 0 then
    bounds[#bounds + 1] = '0-0'
    blocked = blocked or 'unknown_progress'
  end
end
for i = 3, #ARGV do
  if not names[ARGV[i]] then return {0, 'missing_group', false} end
end
local cutoff = now - tonumber(ARGV[1])
if cutoff < 0 then return {0, 'ok', false} end
local function less(a, b)
  local am, as = string.match(a, '^(%d+)%-(%d+)$')
  local bm, bs = string.match(b, '^(%d+)%-(%d+)$')
  if tonumber(am) ~= tonumber(bm) then return tonumber(am) < tonumber(bm) end
  if #as ~= #bs then return #as < #bs end
  return as < bs
end
local minid = tostring(cutoff) .. '-0'
for _, bound in ipairs(bounds) do
  if less(bound, minid) then minid = bound end
end
if minid == '0-0' then return {0, blocked or 'zero_bound', minid} end
local pinned = false
-- Millisecond scores avoid sequence precision/lexical ordering errors. Keep the entire ms
-- containing the oldest pin, so even ids like ms-2 / ms-10 remain protected.
local pin = redis.call('ZRANGE', KEYS[2], 0, 0, 'WITHSCORES')
if #pin > 0 then
  local bound = string.format('%.0f', tonumber(pin[2])) .. '-0'
  if not less(minid, bound) then
    minid = bound
    pinned = true
  end
end
local n = redis.call('XTRIM', key, 'MINID', '~', minid, 'LIMIT', ${TRIM_LIMIT})
return {n, n == 0 and pinned and 'pinned' or 'ok', minid}
`;

export interface TrimResult {
  trimmed: number;
  reason: (typeof TRIM_REASONS)[number];
  minId: string | null;
}
export interface TrimClient {
  trim(
    key: string,
    minAgeMs: number,
    groups: readonly string[],
    deadPinMaxMs?: number,
  ): Promise<TrimResult>;
}

export function redisTrimClient(redis: Redis): TrimClient {
  return {
    async trim(key, minAgeMs, groups, deadPinMaxMs = DEFAULT_DEAD_PIN_MAX_MS) {
      positiveInt('deadPinMaxMs', deadPinMaxMs);
      const account = parseZaloEventsStreamKey(key);
      if (!account) throw new TypeError('invalid account stream key');
      const r: unknown = await redis.eval(
        TRIM_SCRIPT,
        2,
        key,
        zaloPinnedKey(account),
        String(minAgeMs),
        String(deadPinMaxMs),
        ...groups,
      );
      if (
        !Array.isArray(r) ||
        r.length !== 3 ||
        typeof r[0] !== 'number' ||
        !Number.isSafeInteger(r[0]) ||
        r[0] < 0 ||
        !TRIM_REASONS.includes(r[1] as TrimResult['reason']) ||
        !(r[2] === false || r[2] === null || (typeof r[2] === 'string' && /^\d+-\d+$/.test(r[2])))
      ) {
        throw new Error('unexpected trim reply');
      }
      return {
        trimmed: r[0],
        reason: r[1] as TrimResult['reason'],
        minId: typeof r[2] === 'string' ? r[2] : null,
      };
    },
  };
}

export function trimAccountStream(
  client: TrimClient,
  channelAccountId: string,
  minAgeMs: number,
  deadPinMaxMs = DEFAULT_DEAD_PIN_MAX_MS,
): Promise<TrimResult> {
  positiveInt('minAgeMs', minAgeMs);
  positiveInt('deadPinMaxMs', deadPinMaxMs);
  const key = zaloEventsStreamKey(channelAccountId);
  return client.trim(
    key,
    minAgeMs,
    [zaloGatewayGroup(channelAccountId), ZALO_CORE_GROUP],
    deadPinMaxMs,
  );
}

/** S2-06c: call only after every replay using this raw id has been made durable. */
export function unpin(redis: Redis, channelAccountId: string, rawId: string): Promise<number> {
  const key = zaloPinnedKey(channelAccountId);
  if (!/^\d+-\d+$/.test(rawId)) throw new TypeError('invalid raw id');
  return redis.zrem(key, rawId);
}

interface TrimmerOptions {
  client: TrimClient;
  channelAccountId: string;
  minAgeMs: number;
  deadPinMaxMs?: number;
  everyMs?: number;
  scheduler?: Scheduler;
  onError?: (code: 'stream_trim_failed') => unknown;
  onTrimmed?: (r: TrimResult) => unknown;
}

export class StreamTrimmer {
  private readonly scheduler: Scheduler;
  private readonly everyMs: number;
  private timer: { handle?: unknown } | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private started = false;

  constructor(private readonly o: TrimmerOptions) {
    positiveInt('minAgeMs', o.minAgeMs);
    positiveInt('deadPinMaxMs', o.deadPinMaxMs ?? DEFAULT_DEAD_PIN_MAX_MS);
    zaloEventsStreamKey(o.channelAccountId);
    this.everyMs = positiveInt('everyMs', o.everyMs ?? TRIM_EVERY_MS, MAX_TIMEOUT_MS);
    this.scheduler = o.scheduler ?? systemScheduler;
  }

  start(): void {
    if (this.stopped) throw new Error('stopped');
    if (this.started) return;
    this.started = true;
    this.schedule();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const timer = this.timer;
    this.timer = null;
    try {
      if (timer) this.scheduler.clearTimeout(timer.handle);
    } catch {
      // A stale timer remains harmless because this.timer has been cleared.
    }
    await this.running;
  }

  private schedule(): void {
    if (this.stopped) return;
    const timer: { handle?: unknown } = {};
    this.timer = timer;
    try {
      timer.handle = this.scheduler.setTimeout(() => {
        if (this.timer !== timer || this.stopped) return;
        this.timer = null;
        if (this.running) return;
        this.running = this.run().finally(() => {
          this.running = null;
          this.schedule();
        });
      }, this.everyMs);
      const handle = timer.handle as { unref?: () => unknown } | null | undefined;
      if (typeof handle?.unref === 'function') handle.unref();
    } catch {
      this.notice(() => this.o.onError?.('stream_trim_failed'));
    }
  }

  private async run(): Promise<void> {
    try {
      const r = await trimAccountStream(
        this.o.client,
        this.o.channelAccountId,
        this.o.minAgeMs,
        this.o.deadPinMaxMs,
      );
      this.notice(() => this.o.onTrimmed?.(r));
    } catch {
      this.notice(() => this.o.onError?.('stream_trim_failed'));
    }
  }

  private notice(fn: () => unknown): void {
    try {
      void Promise.resolve(fn()).catch(() => undefined);
    } catch {
      // Hook errors are nonfatal.
    }
  }
}
