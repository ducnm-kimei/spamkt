// The only consumer of the core's send commands (invariant 6, S2-14): BRPOP each served account's
// list, check the scope against the DB listing, win the claim fence, send once, push the reply.
// Losing the fence means the core (or an identical earlier envelope) owns that attempt: never sent.
// Codes-only logs (invariant 7): never the envelope, text, threadId or the result.
import {
  parseZaloSendCommandKey,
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
import { MAX_ACCOUNTS } from '../config.js';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import type { Supervisor } from './supervisor.js';

type SendCommandCode =
  | 'SEND_COMMAND_ACCEPTED'
  | 'SEND_COMMAND_INVALID'
  | 'SEND_COMMAND_FOREIGN'
  | 'SEND_COMMAND_FENCED'
  | 'SEND_COMMAND_FAILED'
  | 'SEND_REPLY_FAILED';
type Scope = { tenantId?: string; channelAccountId?: string; attempt?: number };
const uuid = z.uuid();

export class SendCommandServer {
  /** The blocking connection (BRPOP holds it); `redis` stays free for SET and MULTI. */
  readonly client: Redis;
  readonly #redis: Redis;
  readonly #supervisor: Pick<Supervisor, 'send' | 'listed'>;
  readonly #log: GatewayLogger;
  readonly #blockSeconds: number;
  readonly #drainMs: number;
  readonly #inflight = new Set<Promise<void>>();
  readonly #abort = new AbortController();
  #keys: string[] = [];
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
    this.#blockSeconds = options.blockSeconds ?? 5;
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

  /** The accounts to serve (valid UUIDs, lowercased, at most MAX_ACCOUNTS); next BRPOP round. */
  setAccounts(ids: readonly string[]): void {
    const valid = ids.filter((id) => uuid.safeParse(id).success).map((id) => id.toLowerCase());
    this.#keys = [...new Set(valid)].slice(0, MAX_ACCOUNTS).map(zaloSendCommandKey);
  }

  async start(): Promise<void> {
    await this.client.connect();
    if (!this.#closed) this.#loop ??= this.#run();
  }

  async #run(): Promise<void> {
    while (!this.#closed) {
      const keys = this.#keys;
      try {
        if (keys.length === 0) {
          await sleep(this.#blockSeconds * 1_000, undefined, { signal: this.#abort.signal });
          continue;
        }
        const popped = await this.client.brpop(...keys, this.#blockSeconds);
        if (popped) this.#track(popped[0], popped[1]); // not awaited: accounts never wait on each other
      } catch {
        if (this.#closed) return;
        this.#note('SEND_COMMAND_FAILED');
        await sleep(1_000, undefined, { signal: this.#abort.signal }).catch(() => undefined);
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
    if (code === 'SEND_COMMAND_ACCEPTED') this.#log.info(GATEWAY_LOG.sendCommand, fields);
    else this.#log.warn(GATEWAY_LOG.sendCommand, fields);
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
    const { command, attempt } = parsed.data;
    const tenantId = command.tenantId.toLowerCase();
    const scope = { tenantId, channelAccountId: account, attempt };
    if (command.channelAccountId.toLowerCase() !== account)
      return this.#note('SEND_COMMAND_FOREIGN', scope);
    const listed = this.#supervisor.listed(account);
    if (listed?.tenantId.toLowerCase() !== tenantId || listed.desiredState !== 'running')
      return this.#note('SEND_COMMAND_FOREIGN', scope);
    const claimKey = zaloSendClaimKey(account, command.externalMessageId, attempt);
    const claim = await this.#redis.set(
      claimKey,
      ZALO_SEND_CLAIM_GATEWAY,
      'EX',
      ZALO_SEND_CLAIM_TTL_S,
      'NX',
    );
    if (claim !== 'OK') return this.#note('SEND_COMMAND_FENCED', scope);
    const result = await this.#supervisor.send(command, attempt); // never rejects
    const replyKey = zaloSendReplyKey(account, command.externalMessageId, attempt);
    try {
      const replies = await this.#redis
        .multi()
        .lpush(replyKey, JSON.stringify(result))
        .expire(replyKey, ZALO_SEND_REPLY_TTL_S)
        .exec();
      if (!replies || replies.some(([error]) => error)) throw new Error('reply not stored');
    } catch {
      return this.#note('SEND_REPLY_FAILED', scope); // the core records unknown; never re-sent
    }
    this.#note('SEND_COMMAND_ACCEPTED', scope);
  }

  /** Stops the loop and waits (at most drainMs) for in-flight sends; never stops the supervisor. */
  close(): Promise<void> {
    return (this.#closing ??= (async () => {
      this.#closed = true;
      this.#abort.abort();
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
