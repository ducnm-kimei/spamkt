// S2-21c; invariant 4 (dead letters are kept, never silent), invariant 7 (counts only). Every
// `intervalMs` the worker reads the length and the lifetime `entries-added` of the gateway's and
// the core's dead-letter streams (XINFO STREAM, numbers only: no entry is read into a log) and
// warns `ingest.dead_letters` when one is non-empty and grew since the last check, or still
// non-empty `remindMs` after its last warning. A missing stream counts as empty. Global Redis
// state, so no tenant and no database: the platform UI has no count (that would need a grant).
import type { Redis } from 'ioredis';
import { ZALO_CORE_DEAD_LETTER_STREAM, ZALO_DEAD_LETTER_STREAM } from '@spamkt/shared';
import type { createIngestLogger } from './core-consumer.js';

export const DEAD_LETTER_CODES = {
  gateway: 'GATEWAY_DEAD_LETTERS',
  core: 'CORE_DEAD_LETTERS',
} as const;
export interface DeadLetterWatchOptions {
  keys?: { gateway: string; core: string };
  intervalMs?: number;
  remindMs?: number;
}
type Logger = ReturnType<typeof createIngestLogger>;
const MAX_COUNT = 1_000_000;
const MAX_ADDED = 99_999_999;

async function streamCounts(redis: Redis, key: string): Promise<{ length: number; added: number }> {
  let info: unknown[];
  try {
    info = (await redis.xinfo('STREAM', key)) as unknown[];
  } catch (err) {
    if (err instanceof Error && /^ERR no such key\b/.test(err.message))
      return { length: 0, added: 0 };
    throw err;
  }
  const value = (name: string) => Number(info[info.indexOf(name) + 1]);
  const length = value('length');
  const added = value('entries-added'); // Redis/Valkey 7+; else the length stands in
  return { length, added: Number.isSafeInteger(added) ? added : length };
}

export class DeadLetterWatch {
  private readonly keys: Readonly<Record<keyof typeof DEAD_LETTER_CODES, string>>;
  private readonly seen = new Map<string, { added: number; warnedAt: number }>();
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly redis: Redis,
    private readonly logger: Logger,
    private readonly options: DeadLetterWatchOptions = {},
  ) {
    this.keys = options.keys ?? {
      gateway: ZALO_DEAD_LETTER_STREAM,
      core: ZALO_CORE_DEAD_LETTER_STREAM,
    };
  }

  start(): void {
    const tick = () =>
      void (this.running ??= this.check().finally(() => (this.running = undefined)));
    tick();
    this.timer = setInterval(tick, this.options.intervalMs ?? 300_000).unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }

  /** One pass over both streams; a Redis failure is logged and the next tick retries. */
  async check(now = Date.now()): Promise<void> {
    for (const [stream, code] of Object.entries(DEAD_LETTER_CODES)) {
      const key = this.keys[stream as keyof typeof DEAD_LETTER_CODES];
      let counts: { length: number; added: number };
      try {
        counts = await streamCounts(this.redis, key);
      } catch (err) {
        this.logger.warn('ingest.redis_error', { code: 'DEAD_LETTER_CHECK_FAILED', err });
        continue;
      }
      const last = this.seen.get(key);
      const grown = counts.added - (last?.added ?? 0);
      const remind =
        last !== undefined && now - last.warnedAt >= (this.options.remindMs ?? 3_600_000);
      const warn = counts.length > 0 && (grown > 0 || remind);
      this.seen.set(key, { added: counts.added, warnedAt: warn ? now : (last?.warnedAt ?? now) });
      if (!warn) continue;
      this.logger.warn('ingest.dead_letters', {
        code,
        count: Math.min(counts.length, MAX_COUNT),
        added: Math.min(Math.max(grown, 0), MAX_ADDED),
      });
    }
  }
}
