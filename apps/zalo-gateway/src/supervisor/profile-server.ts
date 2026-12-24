// Core profile commands: scoped before any cache access, RAM-only cache, short-lived reply boxes.
import {
  ZALO_PROFILE_COMMAND_PREFIX,
  ZALO_PROFILE_REPLY_TTL_S,
  zaloProfileCommandKey,
  zaloProfileReplyKey,
  zaloProfileRequestSchema,
  type ZaloProfileAnswer,
  type ZaloProfileReply,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { MAX_ACCOUNTS } from '../config.js';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import type { Supervisor } from './supervisor.js';

const CACHE_MS = 10 * 60_000;
const CACHE_MAX = 5_000;
// Profile lookups share the supervisor's IPC pending table with staff sends. Bound intake before
// BRPOP, leaving excess work in Redis and keeping slots available for sends on every account.
export const PROFILE_MAX_INFLIGHT_PER_ACCOUNT = 4;
export const PROFILE_MAX_INFLIGHT = 16;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const uuid = z.uuid();
type Code =
  | 'PROFILE_COMMAND_INVALID'
  | 'PROFILE_COMMAND_EXPIRED'
  | 'PROFILE_COMMAND_FOREIGN'
  | 'PROFILE_COMMAND_FAILED'
  | 'PROFILE_COMMAND_RESUMED'
  | 'PROFILE_COMMAND_ACCEPTED'
  | 'PROFILE_REPLY_FAILED';

export class ProfileServer {
  readonly client: Redis;
  readonly #cache = new Map<string, { reply: ZaloProfileReply; at: number }>();
  readonly #pending = new Map<string, Promise<ZaloProfileReply>>();
  readonly #inflight = new Set<Promise<void>>();
  readonly #activeByKey = new Map<string, number>();
  readonly #abort = new AbortController();
  #keys: string[] = [];
  #wake: (() => void) | undefined;
  #loop: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #closed = false;
  #repliesOpen = true;
  #failures = 0;
  readonly #blockSeconds: number;
  readonly #drainMs: number;
  readonly #redis: Redis;
  readonly #supervisor: Pick<Supervisor, 'profile' | 'listed'>;
  readonly #log: GatewayLogger;

  constructor(
    redis: Redis,
    supervisor: Pick<Supervisor, 'profile' | 'listed'>,
    log: GatewayLogger,
    options: { blockSeconds?: number; drainMs?: number } = {},
  ) {
    this.#redis = redis;
    this.#supervisor = supervisor;
    this.#log = log;
    this.#blockSeconds = options.blockSeconds ?? 2;
    this.#drainMs = options.drainMs ?? 5_000;
    this.client = redis.duplicate({ lazyConnect: true });
    this.client.on('error', () => undefined);
    if (this.client.options.commandTimeout !== undefined)
      this.client.options.commandTimeout = Math.max(
        this.client.options.commandTimeout,
        this.#blockSeconds * 1_000 + 1_000,
      );
  }

  setAccounts(ids: readonly string[]): void {
    const valid = ids.filter((id) => uuid.safeParse(id).success).map((id) => id.toLowerCase());
    this.#keys = [...new Set(valid)].slice(0, MAX_ACCOUNTS).map(zaloProfileCommandKey);
    for (const key of this.#cache.keys())
      if (!this.#keys.includes(zaloProfileCommandKey(key.slice(0, 36)))) this.#cache.delete(key);
    this.#wake?.();
  }

  async start(): Promise<void> {
    await this.client.connect();
    if (!this.#closed) this.#loop ??= this.#run();
  }

  #idle(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, this.#blockSeconds * 1_000);
      this.#wake = done;
    });
  }

  async #run(): Promise<void> {
    while (!this.#closed) {
      try {
        const keys =
          this.#inflight.size >= PROFILE_MAX_INFLIGHT
            ? []
            : this.#keys.filter(
                (key) => (this.#activeByKey.get(key) ?? 0) < PROFILE_MAX_INFLIGHT_PER_ACCOUNT,
              );
        if (keys.length === 0) {
          await this.#idle();
          continue;
        }
        const popped = await this.client.brpop(...keys, this.#blockSeconds);
        if (this.#failures > 0) this.#note('PROFILE_COMMAND_RESUMED');
        this.#failures = 0;
        if (popped && !this.#closed) {
          const [key, raw] = popped;
          this.#activeByKey.set(key, (this.#activeByKey.get(key) ?? 0) + 1);
          const work = this.#handle(key, raw).catch(() => this.#note('PROFILE_COMMAND_FAILED'));
          this.#inflight.add(work);
          void work.finally(() => {
            this.#inflight.delete(work);
            const active = this.#activeByKey.get(key)! - 1;
            if (active === 0) this.#activeByKey.delete(key);
            else this.#activeByKey.set(key, active);
            this.#wake?.();
          });
        }
      } catch {
        if (this.#closed) return;
        if (this.#failures === 0) this.#note('PROFILE_COMMAND_FAILED');
        const delay = BACKOFF_MS[Math.min(this.#failures++, BACKOFF_MS.length - 1)]!;
        await sleep(delay, undefined, { signal: this.#abort.signal }).catch(() => undefined);
      }
    }
  }

  #note(code: Code, channelAccountId?: string): void {
    this.#log.warn(GATEWAY_LOG.sessionError, { code, channelAccountId });
  }

  async #handle(key: string, raw: string): Promise<void> {
    const id = key.startsWith(ZALO_PROFILE_COMMAND_PREFIX)
      ? key.slice(ZALO_PROFILE_COMMAND_PREFIX.length)
      : '';
    const account =
      uuid.safeParse(id).success && key === zaloProfileCommandKey(id) ? id : undefined;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return this.#note('PROFILE_COMMAND_INVALID', account);
    }
    const parsed = zaloProfileRequestSchema.safeParse(value);
    if (!account || !parsed.success) return this.#note('PROFILE_COMMAND_INVALID', account);
    const request = parsed.data;
    if (Date.now() > request.notAfter) return this.#note('PROFILE_COMMAND_EXPIRED', account);
    const listed = this.#supervisor.listed(account);
    if (
      !this.#keys.includes(key) ||
      request.channelAccountId.toLowerCase() !== account ||
      listed?.tenantId.toLowerCase() !== request.tenantId.toLowerCase() ||
      listed.desiredState !== 'running'
    )
      return this.#note('PROFILE_COMMAND_FOREIGN', account);
    const reply = await this.#profile(account, request.uid);
    if (!this.#repliesOpen) return;
    try {
      await this.#redis.set(
        zaloProfileReplyKey(account, request.requestId),
        JSON.stringify(reply),
        'EX',
        ZALO_PROFILE_REPLY_TTL_S,
      );
      this.#note('PROFILE_COMMAND_ACCEPTED', account);
    } catch {
      this.#note('PROFILE_REPLY_FAILED', account);
    }
  }

  #profile(account: string, uid: string | string[]): Promise<ZaloProfileAnswer> {
    // A batch is never cached: each of its uids is asked once by the sweep that claimed it.
    if (Array.isArray(uid))
      return Promise.try(() => this.#supervisor.profile(account, uid)).catch(
        (): ZaloProfileAnswer => ({ status: 'error', code: 'failed' }),
      );
    const key = `${account}:${uid}`;
    const cached = this.#cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_MS) return Promise.resolve(cached.reply);
    this.#cache.delete(key);
    const pending = this.#pending.get(key);
    if (pending) return pending;
    const result = Promise.try(
      () => this.#supervisor.profile(account, uid) as Promise<ZaloProfileReply>,
    )
      .catch((): ZaloProfileReply => ({ status: 'error', code: 'failed' }))
      .then((reply) => {
        if (
          !this.#closed &&
          reply.status !== 'error' &&
          this.#keys.includes(zaloProfileCommandKey(account))
        ) {
          this.#cache.set(key, { reply, at: Date.now() });
          const oldest = this.#cache.keys().next();
          if (this.#cache.size > CACHE_MAX && !oldest.done) this.#cache.delete(oldest.value);
        }
        return reply;
      });
    this.#pending.set(key, result);
    void result.finally(() => this.#pending.delete(key));
    return result;
  }

  close(): Promise<void> {
    return (this.#closing ??= (async () => {
      this.#closed = true;
      this.#abort.abort();
      this.#wake?.();
      this.client.disconnect();
      await this.#loop;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...this.#inflight]),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, this.#drainMs))),
      ]);
      clearTimeout(timer);
      this.#repliesOpen = false;
      this.#cache.clear();
      this.#pending.clear();
    })());
  }
}
