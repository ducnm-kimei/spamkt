// The only consumer of the core's send commands (invariant 6, S2-14): BRPOP each served account's
// list, drop envelopes past notAfter, check the scope against the DB listing, win the claim fence,
// send once, store the reply (a STRING with a TTL). Losing the fence means the core (or an identical
// earlier envelope) owns that attempt: never sent.
// Codes-only logs (invariant 7): never the envelope, text, threadId or the result.
import {
  parseZaloSendCommandKey,
  type SendCommand,
  type SendResult,
  ZALO_SEND_CLAIM_GATEWAY,
  ZALO_SEND_CLAIM_TTL_S,
  ZALO_SEND_REPLY_TTL_S,
  zaloSendClaimKey,
  zaloSendCommandKey,
  zaloSendReplyKey,
  zaloSendRequestSchema,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { failed } from '../channel/send-queue.js';
import { MAX_ACCOUNTS } from '../config.js';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import type { Supervisor } from './supervisor.js';

type SendCommandCode =
  | 'SEND_COMMAND_ACCEPTED'
  | 'SEND_COMMAND_INVALID'
  | 'SEND_COMMAND_FOREIGN'
  | 'SEND_COMMAND_EXPIRED'
  | 'SEND_COMMAND_FENCED'
  | 'SEND_COMMAND_FAILED'
  | 'SEND_COMMAND_RESUMED'
  | 'SEND_CLAIM_FAILED'
  | 'SEND_REPLY_FAILED';
type Scope = { tenantId?: string; channelAccountId?: string; attempt?: number };
const uuid = z.uuid();
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
/** A `gateway` claim with at least this TTL left was set within the last few seconds. */
const FRESH_CLAIM_TTL_S = ZALO_SEND_CLAIM_TTL_S - 10;

export class SendCommandServer {
  /** The blocking connection (BRPOP holds it); `redis` stays free for SET and GET. */
  readonly client: Redis;
  readonly #redis: Redis;
  readonly #supervisor: Pick<Supervisor, 'send' | 'listed'>;
  readonly #log: GatewayLogger;
  readonly #blockSeconds: number;
  readonly #drainMs: number;
  readonly #inflight = new Set<Promise<void>>();
  /** Claims this server won whose reply is not stored yet: never answered "not sent" by #unclaimed. */
  readonly #held = new Set<string>();
  readonly #abort = new AbortController();
  #keys: string[] = [];
  #wake: (() => void) | undefined;
  #failures = 0;
  #closed = false;
  #loop: Promise<void> | undefined;
  #closing: Promise<void> | undefined;

  constructor(
    redis: Redis,
    supervisor: Pick<Supervisor, 'send' | 'listed'>,
    log: GatewayLogger,
    options: { blockSeconds?: number; drainMs?: number } = {},
  ) {
    this.#redis = redis;
    this.#supervisor = supervisor;
    this.#log = log;
    this.#blockSeconds = options.blockSeconds ?? 2;
    this.#drainMs = options.drainMs ?? 5_000;
    this.client = redis.duplicate({ lazyConnect: true });
    this.client.on('error', () => undefined); // awaited commands report failures (code-only log)
    // ioredis applies commandTimeout to BRPOP too: leave the block time to expire first.
    if (this.client.options.commandTimeout !== undefined)
      this.client.options.commandTimeout = Math.max(
        this.client.options.commandTimeout,
        this.#blockSeconds * 1_000 + 1_000,
      );
  }

  /** The accounts to serve (valid UUIDs, lowercased, at most MAX_ACCOUNTS). An idle loop wakes at
   * once; a BRPOP already blocking on the old keys ends within blockSeconds. */
  setAccounts(ids: readonly string[]): void {
    const valid = ids.filter((id) => uuid.safeParse(id).success).map((id) => id.toLowerCase());
    const keys = [...new Set(valid)].slice(0, MAX_ACCOUNTS).map(zaloSendCommandKey);
    const changed = keys.length !== this.#keys.length || keys.some((k, i) => k !== this.#keys[i]);
    this.#keys = keys;
    if (changed) this.#wake?.();
  }

  async start(): Promise<void> {
    await this.client.connect();
    if (!this.#closed) this.#loop ??= this.#run();
  }

  /** Waits `ms`, or less when setAccounts changes the accounts or close() is called. */
  #idle(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.#wake === done) this.#wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#wake = done;
    });
  }

  async #run(): Promise<void> {
    while (!this.#closed) {
      const keys = this.#keys;
      try {
        if (keys.length === 0) {
          await this.#idle(this.#blockSeconds * 1_000);
          continue;
        }
        const popped = await this.client.brpop(...keys, this.#blockSeconds);
        if (this.#failures > 0) this.#note('SEND_COMMAND_RESUMED');
        this.#failures = 0;
        if (popped) this.#track(popped[0], popped[1]); // not awaited: accounts never wait on each other
      } catch {
        if (this.#closed) return;
        // Backoff 1 s → 30 s; logged when the loop starts failing, and once when it recovers.
        if (this.#failures === 0) this.#note('SEND_COMMAND_FAILED');
        const wait = BACKOFF_MS[Math.min(this.#failures, BACKOFF_MS.length - 1)]!;
        this.#failures += 1;
        await sleep(wait, undefined, { signal: this.#abort.signal }).catch(() => undefined);
      }
    }
  }

  #track(key: string, raw: string): void {
    const task = this.#handle(key, raw).catch(() => this.#note('SEND_COMMAND_FAILED'));
    this.#inflight.add(task);
    void task.finally(() => this.#inflight.delete(task));
  }

  #note(code: SendCommandCode, scope: Scope = {}): void {
    const fields = { code, ...scope };
    if (code === 'SEND_COMMAND_ACCEPTED' || code === 'SEND_COMMAND_RESUMED')
      this.#log.info(GATEWAY_LOG.sendCommand, fields);
    else this.#log.warn(GATEWAY_LOG.sendCommand, fields);
  }

  /** Stores `result` in the reply box; `onlyIfEmpty` never replaces a reply already stored. */
  async #reply(replyKey: string, result: SendResult, onlyIfEmpty = false): Promise<boolean> {
    const value = JSON.stringify(result);
    try {
      const stored = onlyIfEmpty
        ? await this.#redis.set(replyKey, value, 'EX', ZALO_SEND_REPLY_TTL_S, 'NX')
        : await this.#redis.set(replyKey, value, 'EX', ZALO_SEND_REPLY_TTL_S);
      return stored === 'OK';
    } catch {
      return false;
    }
  }

  async #handle(key: string, raw: string): Promise<void> {
    const account = parseZaloSendCommandKey(key);
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return this.#note('SEND_COMMAND_INVALID', account ? { channelAccountId: account } : {});
    }
    const parsed = zaloSendRequestSchema.safeParse(value);
    if (!account || !parsed.success)
      return this.#note('SEND_COMMAND_INVALID', account ? { channelAccountId: account } : {});
    const { command, attempt, notAfter } = parsed.data;
    const tenantId = command.tenantId.toLowerCase();
    const scope = { tenantId, channelAccountId: account, attempt };
    if (command.channelAccountId.toLowerCase() !== account)
      return this.#note('SEND_COMMAND_FOREIGN', scope);
    // The core stopped waiting (it fences the attempt): never claimed, never sent.
    if (Date.now() > notAfter) return this.#note('SEND_COMMAND_EXPIRED', scope);
    const listed = this.#supervisor.listed(account);
    if (listed?.tenantId.toLowerCase() !== tenantId || listed.desiredState !== 'running')
      return this.#note('SEND_COMMAND_FOREIGN', scope);
    const claimKey = zaloSendClaimKey(account, command.externalMessageId, attempt);
    const replyKey = zaloSendReplyKey(account, command.externalMessageId, attempt);
    let claim: string | null;
    try {
      claim = await this.#redis.set(
        claimKey,
        ZALO_SEND_CLAIM_GATEWAY,
        'EX',
        ZALO_SEND_CLAIM_TTL_S,
        'NX',
      );
    } catch {
      return this.#unclaimed(command, claimKey, replyKey, scope);
    }
    if (claim !== 'OK') return this.#note('SEND_COMMAND_FENCED', scope);
    this.#held.add(claimKey);
    const result = await this.#supervisor.send(command, attempt); // never rejects
    // A reply that failed to store keeps the claim held: #unclaimed never answers it "not sent".
    if (!(await this.#reply(replyKey, result))) return this.#note('SEND_REPLY_FAILED', scope);
    this.#held.delete(claimKey);
    this.#note('SEND_COMMAND_ACCEPTED', scope);
  }

  /**
   * The claim SET failed, but it may have reached Redis. Re-read it: a `gateway` claim set by this
   * very call (nearly full TTL, held by no other handler of this server) is answered `not_connected`
   * (retryable: nothing was sent) so the core retries instead of waiting for nothing. Anything else
   * is left alone: no claim lets the core fence; another holder answers itself.
   */
  async #unclaimed(
    command: SendCommand,
    claimKey: string,
    replyKey: string,
    scope: Scope,
  ): Promise<void> {
    try {
      const claim = await this.#redis.get(claimKey);
      const ttl = await this.#redis.ttl(claimKey);
      if (
        claim === ZALO_SEND_CLAIM_GATEWAY &&
        ttl >= FRESH_CLAIM_TTL_S &&
        !this.#held.has(claimKey)
      )
        await this.#reply(replyKey, failed(command, 'not_connected', true), true);
    } catch {
      // Unreadable: the core fences or records unknown; never sent from here.
    }
    this.#note('SEND_CLAIM_FAILED', scope);
  }

  /** Stops the loop and waits (at most drainMs) for in-flight sends; never stops the supervisor. */
  close(): Promise<void> {
    return (this.#closing ??= (async () => {
      this.#closed = true;
      this.#abort.abort();
      this.#wake?.();
      this.client.disconnect(); // the pending BRPOP rejects: ignored once closed
      await this.#loop;
      let timer: NodeJS.Timeout | undefined;
      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.#drainMs);
      });
      await Promise.race([Promise.allSettled([...this.#inflight]), bound]);
      clearTimeout(timer);
    })());
  }
}
