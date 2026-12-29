// The only consumer of the core's send commands (invariant 6, S2-14): BRPOP each served account's
// list, drop envelopes past notAfter, check the scope against the DB listing, win the claim fence,
// send once, store the reply (a STRING with a TTL). Losing the fence means the core (or an identical
// earlier envelope) owns that attempt: never sent.
// Portal verification codes (S11-04b) ride a second list per account, served first: the envelope
// holds the code and uid only sealed (tenant DEK), opened here just before the send, never logged.
// Codes-only logs (invariant 7): never the envelope, text, threadId, code, uid or the result.
import {
  parseZaloSendCommandKey,
  parseZaloVerifyCommandKey,
  type SendResult,
  ZALO_SEND_CLAIM_GATEWAY,
  ZALO_SEND_CLAIM_TTL_S,
  ZALO_SEND_REPLY_TTL_S,
  ZALO_VERIFY_COMMAND_PREFIX,
  zaloSendClaimKey,
  zaloSendCommandKey,
  zaloSendReplyKey,
  zaloSendRequestSchema,
  zaloVerifyBinding,
  zaloVerifyClaimKey,
  zaloVerifyCommandKey,
  zaloVerifyPayloadSchema,
  zaloVerifyReplyKey,
  zaloVerifyRequestSchema,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { MAX_ACCOUNTS } from '../config.js';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import type { VerificationSend } from '../channel/send-queue.js';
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
  | 'SEND_REPLY_FAILED'
  | 'VERIFY_COMMAND_ACCEPTED'
  | 'VERIFY_COMMAND_INVALID'
  | 'VERIFY_COMMAND_FOREIGN'
  | 'VERIFY_COMMAND_EXPIRED'
  | 'VERIFY_COMMAND_FENCED'
  | 'VERIFY_SEAL_INVALID';
type Scope = { tenantId?: string; channelAccountId?: string; attempt?: number; sdkCode?: number };
/** Of a result, only the provider's numeric code is logged. */
const codeOf = (result: SendResult) =>
  result.status === 'failed' && result.sdkCode !== undefined ? { sdkCode: result.sdkCode } : {};
const uuid = z.uuid();
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

/** Opens the sealed payload of a code command and sends it (the credential store + the supervisor). */
export interface VerifyDelivery {
  /** The caller zeroes the returned plaintext. Throws when the envelope does not open. */
  open(tenantId: string, binding: string, sealed: Buffer): Promise<Buffer>;
  send(v: VerificationSend): Promise<SendResult>;
}

export class SendCommandServer {
  /** The blocking connection (BRPOP holds it); `redis` stays free for SET and GET. */
  readonly client: Redis;
  readonly #redis: Redis;
  readonly #supervisor: Pick<Supervisor, 'send' | 'listed'>;
  readonly #log: GatewayLogger;
  readonly #verify: VerifyDelivery | undefined;
  readonly #blockSeconds: number;
  readonly #drainMs: number;
  readonly #inflight = new Set<Promise<void>>();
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
    options: { blockSeconds?: number; drainMs?: number; verify?: VerifyDelivery } = {},
  ) {
    this.#redis = redis;
    this.#verify = options.verify;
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
    const accounts = [...new Set(valid)].slice(0, MAX_ACCOUNTS);
    // Verification lists first: BRPOP serves the first non-empty key (a code is time-boxed).
    const keys = [
      ...(this.#verify ? accounts.map(zaloVerifyCommandKey) : []),
      ...accounts.map(zaloSendCommandKey),
    ];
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
    if (
      code === 'SEND_COMMAND_ACCEPTED' ||
      code === 'SEND_COMMAND_RESUMED' ||
      code === 'VERIFY_COMMAND_ACCEPTED'
    )
      this.#log.info(GATEWAY_LOG.sendCommand, fields);
    else this.#log.warn(GATEWAY_LOG.sendCommand, fields);
  }

  /** Stores `result` in the reply box (only after this server won the claim and sent). */
  async #reply(replyKey: string, result: SendResult): Promise<boolean> {
    try {
      const stored = await this.#redis.set(
        replyKey,
        JSON.stringify(result),
        'EX',
        ZALO_SEND_REPLY_TTL_S,
      );
      return stored === 'OK';
    } catch {
      return false;
    }
  }

  /**
   * One portal code command: validate, fence, open the seal, send once (outside the seal's try, so
   * a send failure is never taken for a bad seal), store the reply. Ids only in logs and replies.
   */
  async #handleVerify(key: string, raw: string): Promise<void> {
    const verify = this.#verify;
    const account = parseZaloVerifyCommandKey(key);
    const bare: Scope = account ? { channelAccountId: account } : {};
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return this.#note('VERIFY_COMMAND_INVALID', bare);
    }
    const parsed = zaloVerifyRequestSchema.safeParse(value);
    if (!verify || !account || !parsed.success) return this.#note('VERIFY_COMMAND_INVALID', bare);
    const { requestId, notAfter, sealed } = parsed.data;
    const tenantId = parsed.data.tenantId.toLowerCase();
    const id = requestId.toLowerCase();
    const scope: Scope = { tenantId, channelAccountId: account };
    if (parsed.data.channelAccountId.toLowerCase() !== account)
      return this.#note('VERIFY_COMMAND_FOREIGN', scope);
    if (Date.now() > notAfter) return this.#note('VERIFY_COMMAND_EXPIRED', scope);
    const listed = this.#supervisor.listed(account);
    if (listed?.tenantId.toLowerCase() !== tenantId || listed.desiredState !== 'running')
      return this.#note('VERIFY_COMMAND_FOREIGN', scope);
    let claim: string | null;
    try {
      claim = await this.#redis.set(
        zaloVerifyClaimKey(account, id),
        ZALO_SEND_CLAIM_GATEWAY,
        'EX',
        ZALO_SEND_CLAIM_TTL_S,
        'NX',
      );
    } catch {
      return this.#note('SEND_CLAIM_FAILED', scope); // never sent, never answered from here
    }
    if (claim !== 'OK') return this.#note('VERIFY_COMMAND_FENCED', scope);
    let payload: { code: string; uid: string } | undefined;
    let plain: Buffer | undefined;
    try {
      plain = await verify.open(tenantId, zaloVerifyBinding(id), Buffer.from(sealed, 'base64'));
      payload = zaloVerifyPayloadSchema.parse(JSON.parse(plain.toString('utf8')));
    } catch {
      this.#note('VERIFY_SEAL_INVALID', scope);
    } finally {
      plain?.fill(0);
    }
    const result: SendResult = payload
      ? await verify.send({
          tenantId,
          channelAccountId: account,
          requestId: id,
          uid: payload.uid,
          code: payload.code,
        })
      : {
          status: 'failed',
          tenantId,
          channelAccountId: account,
          externalMessageId: id,
          error: 'invalid_command',
          retryable: false,
        };
    if (!(await this.#reply(zaloVerifyReplyKey(account, id), result)))
      return this.#note('SEND_REPLY_FAILED', scope);
    this.#note('VERIFY_COMMAND_ACCEPTED', { ...scope, ...codeOf(result) });
  }

  async #handle(key: string, raw: string): Promise<void> {
    if (key.startsWith(ZALO_VERIFY_COMMAND_PREFIX)) return this.#handleVerify(key, raw);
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
      // The SET may still have reached Redis, and another gateway process may hold this claim: never
      // sent and never answered from here. The core finds no reply and records the attempt unknown.
      return this.#note('SEND_CLAIM_FAILED', scope);
    }
    if (claim !== 'OK') return this.#note('SEND_COMMAND_FENCED', scope);
    const result = await this.#supervisor.send(command, attempt); // never rejects
    if (!(await this.#reply(replyKey, result))) return this.#note('SEND_REPLY_FAILED', scope);
    this.#note('SEND_COMMAND_ACCEPTED', { ...scope, ...codeOf(result) });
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
