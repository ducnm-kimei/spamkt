// Core phone lookup commands (S11-01b): the account and its live session are checked before any
// cache access; results are cached in RAM only and answered through short-lived reply boxes.
import {
  ZALO_LOOKUP_COMMAND_PREFIX,
  ZALO_LOOKUP_MAX_COMMAND_BYTES,
  ZALO_LOOKUP_REPLY_TTL_S,
  ZALO_LOOKUP_WAIT_MS,
  zaloLookupCommandKey,
  zaloLookupReplyKey,
  zaloLookupRequestSchema,
  type PhoneLookupRequest,
  type PhoneLookupResult,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { MAX_ACCOUNTS } from '../config.js';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import { LookupCache } from './lookup-cache.js';
import type { Supervisor } from './supervisor.js';

// Lookups share the supervisor's IPC pending table with staff sends. Bound intake before BRPOP,
// leaving excess work in Redis and keeping slots available for sends on every account.
export const LOOKUP_MAX_INFLIGHT_PER_ACCOUNT = 4;
export const LOOKUP_MAX_INFLIGHT = 16;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const uuid = z.uuid();
type Code =
  | 'LOOKUP_COMMAND_INVALID'
  | 'LOOKUP_COMMAND_EXPIRED'
  | 'LOOKUP_COMMAND_FOREIGN'
  | 'LOOKUP_COMMAND_FAILED'
  | 'LOOKUP_COMMAND_RESUMED'
  | 'LOOKUP_COMMAND_ACCEPTED'
  | 'LOOKUP_REPLY_FAILED';
type LookupSupervisor = Pick<Supervisor, 'lookup' | 'session' | 'listed'>;

export class LookupServer {
  readonly client: Redis;
  readonly #cache = new LookupCache();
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
  readonly #supervisor: LookupSupervisor;
  readonly #log: GatewayLogger;

  constructor(
    redis: Redis,
    supervisor: LookupSupervisor,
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

  /** The accounts to serve; a removed or stopped one loses its cached results. */
  setAccounts(ids: readonly string[]): void {
    const valid = ids.filter((id) => uuid.safeParse(id).success).map((id) => id.toLowerCase());
    const keys = [...new Set(valid)].slice(0, MAX_ACCOUNTS).map(zaloLookupCommandKey);
    for (const key of this.#keys)
      if (!keys.includes(key)) this.invalidate(key.slice(ZALO_LOOKUP_COMMAND_PREFIX.length));
    // A new listing keeps the current turn order (#rotate); new accounts join at the end.
    const kept = this.#keys.filter((key) => keys.includes(key));
    this.#keys = [...kept, ...keys.filter((key) => !kept.includes(key))];
    this.#wake?.();
  }

  /** The account's authenticated session ended (supervisor hook). */
  invalidate(channelAccountId: string): void {
    this.#cache.invalidate(channelAccountId);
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
          this.#inflight.size >= LOOKUP_MAX_INFLIGHT
            ? []
            : this.#keys.filter(
                (key) => (this.#activeByKey.get(key) ?? 0) < LOOKUP_MAX_INFLIGHT_PER_ACCOUNT,
              );
        if (keys.length === 0) {
          await this.#idle();
          continue;
        }
        const popped = await this.client.brpop(...keys, this.#blockSeconds);
        if (this.#failures > 0) this.#note('LOOKUP_COMMAND_RESUMED');
        this.#failures = 0;
        if (popped && !this.#closed) {
          this.#rotate(popped[0]);
          this.#accept(...popped);
        }
      } catch {
        if (this.#closed) return;
        if (this.#failures === 0) this.#note('LOOKUP_COMMAND_FAILED');
        const delay = BACKOFF_MS[Math.min(this.#failures++, BACKOFF_MS.length - 1)]!;
        await sleep(delay, undefined, { signal: this.#abort.signal }).catch(() => undefined);
      }
    }
  }

  /** BRPOP serves the first non-empty key, so a served account goes to the back of the line. */
  #rotate(key: string): void {
    const at = this.#keys.indexOf(key);
    if (at >= 0) this.#keys.push(...this.#keys.splice(at, 1));
  }

  #accept(key: string, raw: string): void {
    this.#activeByKey.set(key, (this.#activeByKey.get(key) ?? 0) + 1);
    const work = this.#handle(key, raw).catch(() => this.#note('LOOKUP_COMMAND_FAILED'));
    this.#inflight.add(work);
    void work.finally(() => {
      this.#inflight.delete(work);
      const active = this.#activeByKey.get(key)! - 1;
      if (active === 0) this.#activeByKey.delete(key);
      else this.#activeByKey.set(key, active);
      this.#wake?.();
    });
  }

  /** Codes and the account id only: a command carries a full phone (invariant 7). */
  #note(code: Code, channelAccountId?: string): void {
    this.#log.warn(GATEWAY_LOG.sessionError, { code, channelAccountId });
  }

  async #handle(key: string, raw: string): Promise<void> {
    const id = key.slice(ZALO_LOOKUP_COMMAND_PREFIX.length);
    const account = uuid.safeParse(id).success ? id : undefined;
    let value: unknown;
    try {
      if (Buffer.byteLength(raw) <= ZALO_LOOKUP_MAX_COMMAND_BYTES) value = JSON.parse(raw);
    } catch {
      // Refused by the schema below; the parse error may quote the phone.
    }
    const parsed = zaloLookupRequestSchema.safeParse(value);
    if (!account || !parsed.success) return this.#note('LOOKUP_COMMAND_INVALID', account);
    const { requestId, phone, notAfter } = parsed.data;
    if (Date.now() >= notAfter) return this.#note('LOOKUP_COMMAND_EXPIRED', account);
    const tenantId = parsed.data.tenantId.toLowerCase();
    const listed = this.#supervisor.listed(account);
    if (
      !this.#keys.includes(key) ||
      parsed.data.channelAccountId.toLowerCase() !== account ||
      listed?.tenantId.toLowerCase() !== tenantId ||
      listed.desiredState !== 'running'
    )
      return this.#note('LOOKUP_COMMAND_FOREIGN', account);
    const reply = await this.#lookup(
      { tenantId, channelAccountId: account, phone },
      Math.min(notAfter, Date.now() + ZALO_LOOKUP_WAIT_MS),
    );
    if (!this.#repliesOpen) return;
    try {
      await this.#redis.set(
        zaloLookupReplyKey(account, requestId),
        JSON.stringify(reply),
        'EX',
        ZALO_LOOKUP_REPLY_TTL_S,
      );
      this.#note('LOOKUP_COMMAND_ACCEPTED', account);
    } catch {
      this.#note('LOOKUP_REPLY_FAILED', account);
    }
  }

  /** A cached or coalesced result also needs the session it was made in to be still live. */
  async #lookup(request: PhoneLookupRequest, deadline: number): Promise<PhoneLookupResult> {
    const gone: PhoneLookupResult = { ...request, status: 'not_connected' };
    const account = request.channelAccountId;
    const session = this.#supervisor.session(account);
    if (!session || session.tenantId !== request.tenantId) return gone;
    const { generation } = session;
    const result = await this.#cache.get(request, generation, () =>
      this.#supervisor.lookup(request, generation, deadline),
    );
    return this.#supervisor.session(account)?.generation === generation ? result : gone;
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
    })());
  }
}
