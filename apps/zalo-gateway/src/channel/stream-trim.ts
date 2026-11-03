import { zaloEventsStreamKey, zaloGatewayGroup, ZALO_CORE_GROUP } from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { systemScheduler, type Scheduler } from '../session/lifecycle.js';
import { MAX_TIMEOUT_MS } from '../stall.js';
import { positiveInt } from '../stream.js';

export const TRIM_EVERY_MS = 60_000;

// Each group's smallest pending id, or its last delivered id when idle, protects every PEL
// entry and unread entry. Keep last-delivered itself: conservative, no 64-bit seq increment.
// Atomic inspection + trim prevents a group being recreated behind the bound between commands.
export const TRIM_SCRIPT = `
local key = KEYS[1]
if redis.call('EXISTS', key) == 0 then return {0, 'no_stream', false} end
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local groups = redis.call('XINFO', 'GROUPS', key)
local names = {}
local bounds = {}
for _, group in ipairs(groups) do
  local name, last
  for i = 1, #group, 2 do
    if group[i] == 'name' then name = group[i + 1] end
    if group[i] == 'last-delivered-id' then last = group[i + 1] end
  end
  names[name] = true
  local pending = redis.call('XPENDING', key, name)
  bounds[#bounds + 1] = pending[1] > 0 and pending[2] or last
end
for i = 2, #ARGV do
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
local n = redis.call('XTRIM', key, 'MINID', minid)
return {n, 'ok', minid}
`;

export interface TrimResult {
  trimmed: number;
  reason: 'ok' | 'no_stream' | 'missing_group';
  minId: string | null;
}
export interface TrimClient {
  trim(key: string, minAgeMs: number, groups: readonly string[]): Promise<TrimResult>;
}

export function redisTrimClient(redis: Redis): TrimClient {
  return {
    async trim(key, minAgeMs, groups) {
      const r: unknown = await redis.eval(TRIM_SCRIPT, 1, key, String(minAgeMs), ...groups);
      if (
        !Array.isArray(r) ||
        r.length !== 3 ||
        typeof r[0] !== 'number' ||
        !Number.isSafeInteger(r[0]) ||
        r[0] < 0 ||
        !['ok', 'no_stream', 'missing_group'].includes(r[1] as string) ||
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
): Promise<TrimResult> {
  positiveInt('minAgeMs', minAgeMs, MAX_TIMEOUT_MS);
  const key = zaloEventsStreamKey(channelAccountId);
  return client.trim(key, minAgeMs, [zaloGatewayGroup(channelAccountId), ZALO_CORE_GROUP]);
}

interface TrimmerOptions {
  client: TrimClient;
  channelAccountId: string;
  minAgeMs: number;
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
    positiveInt('minAgeMs', o.minAgeMs, MAX_TIMEOUT_MS);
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
      const r = await trimAccountStream(this.o.client, this.o.channelAccountId, this.o.minAgeMs);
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
