// The core end of the single send path to the Zalo gateway (invariant 6, S2-14; protocol in
// packages/shared/src/zalo-streams.ts): push the command, wait for the reply, fence the attempt.
// Only send.processor.ts may import this file (test/send-path-boundary.test.ts). No logging (the
// caller logs codes only, invariant 7) and no database: never call it inside a transaction.
import {
  type SendCommand,
  sendCommandSchema,
  type SendResult,
  sendResultSchema,
  ZALO_SEND_ACCEPT_MS,
  ZALO_SEND_CLAIM_CORE,
  ZALO_SEND_CLAIM_GATEWAY,
  ZALO_SEND_CLAIM_TTL_S,
  ZALO_SEND_COMMAND_TTL_S,
  ZALO_SEND_RESULT_WAIT_MS,
  zaloSendClaimKey,
  zaloSendCommandKey,
  zaloSendReplyKey,
  type ZaloSendRequest,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';

/** `not_accepted`: the core holds the fence, the gateway can never send this attempt (retryable).
 * `no_result`: the gateway may have sent; the caller records `unknown` and never re-sends. */
export type GatewayOutcome =
  { kind: 'result'; result: SendResult } | { kind: 'not_accepted' } | { kind: 'no_result' };

export interface GatewayTiming {
  acceptMs: number;
  resultMs: number;
}
const DEFAULT_TIMING: GatewayTiming = {
  acceptMs: ZALO_SEND_ACCEPT_MS,
  resultMs: ZALO_SEND_RESULT_WAIT_MS,
};

/**
 * Options of the per-call connection, whatever the template's (a BullMQ connection has
 * `maxRetriesPerRequest: null`, so its commands would wait forever for Redis): every command fails
 * within a bounded time when Redis drops or stops answering. The offline queue stays on because the
 * duplicate is still connecting when the first GET is issued.
 */
export const GATEWAY_REDIS_OPTIONS = {
  maxRetriesPerRequest: 1,
  commandTimeout: 5_000,
  enableOfflineQueue: true,
} as const;

const NO_RESULT: GatewayOutcome = { kind: 'no_result' };
const NOT_ACCEPTED: GatewayOutcome = { kind: 'not_accepted' };

function resultOf(value: string, command: SendCommand): GatewayOutcome {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    return NO_RESULT;
  }
  const parsed = sendResultSchema.safeParse(raw);
  if (!parsed.success) return NO_RESULT;
  const result = parsed.data;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const matches =
    same(result.tenantId, command.tenantId) &&
    same(result.channelAccountId, command.channelAccountId) &&
    same(result.externalMessageId, command.externalMessageId);
  // A reply that is not this command's is not proof of "not sent": the gateway may have sent it.
  return matches ? { kind: 'result', result } : NO_RESULT;
}

const POLL_MS = 100;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Polls the reply box (a STRING: reading never consumes it) until `deadline`; null when none. */
async function replyBy(conn: Redis, replyKey: string, deadline: number): Promise<string | null> {
  for (;;) {
    const value = await conn.get(replyKey);
    if (value !== null) return value;
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await pause(Math.min(POLL_MS, left));
  }
}

/** Fences an attempt the core never pushed (claim `core`, NX): true when it can never go out
 * (this call or an earlier fence holds it); false when the gateway claimed it (it may be sent). */
export async function fenceSendAttempt(
  redis: Redis,
  channelAccountId: string,
  externalMessageId: string,
  attempt: number,
): Promise<boolean> {
  const key = zaloSendClaimKey(
    channelAccountId.toLowerCase(),
    externalMessageId.toLowerCase(),
    attempt,
  );
  const won = await redis.set(key, ZALO_SEND_CLAIM_CORE, 'EX', ZALO_SEND_CLAIM_TTL_S, 'NX');
  return won === 'OK' || (await redis.get(key)) === ZALO_SEND_CLAIM_CORE;
}

/**
 * Sends `command` (attempt index 0..ZALO_SEND_MAX_ATTEMPT) through the gateway at most once.
 * `redis` is only a template: each call opens its own connection with `redis.duplicate()` (bounded by
 * GATEWAY_REDIS_OPTIONS) and closes it before returning, so the caller's connection and its options
 * are never touched. Safe to re-run
 * for the same attempt (a re-delivered job): a `gateway` claim only waits for the stored reply (the
 * reply box is a STRING with a TTL, read without consuming it), a `core` claim answers
 * `not_accepted`, neither pushes again. The command is LPUSHed and the gateway BRPOPs (FIFO); the
 * envelope carries `notAfter` (push time + acceptMs) past which the gateway drops it unsent.
 * Rejects on a Redis error before the push (the command was certainly not sent). A failed push may
 * still have reached Redis, so from the push on the attempt is handled as pushed: wait for a reply,
 * then fence; any later Redis error is `no_result` (it may have been sent).
 */
export async function sendThroughGateway(
  redis: Redis,
  command: SendCommand,
  attempt: number,
  timing: GatewayTiming = DEFAULT_TIMING,
): Promise<GatewayOutcome> {
  const parsed = sendCommandSchema.parse(command);
  const account = parsed.channelAccountId.toLowerCase();
  const messageId = parsed.externalMessageId.toLowerCase();
  const cmdKey = zaloSendCommandKey(account);
  const claimKey = zaloSendClaimKey(account, messageId, attempt);
  const replyKey = zaloSendReplyKey(account, messageId, attempt);
  const conn = redis.duplicate(GATEWAY_REDIS_OPTIONS);
  conn.on('error', () => undefined); // awaited commands report failures
  try {
    const started = Date.now();
    const claim = await conn.get(claimKey);
    if (claim === ZALO_SEND_CLAIM_CORE) return NOT_ACCEPTED;
    if (claim !== ZALO_SEND_CLAIM_GATEWAY) {
      const notAfter = Date.now() + timing.acceptMs;
      const request: ZaloSendRequest = { version: 1, attempt, notAfter, command: parsed };
      const payload = JSON.stringify(request);
      try {
        await conn.multi().lpush(cmdKey, payload).expire(cmdKey, ZALO_SEND_COMMAND_TTL_S).exec();
      } catch {
        // It may have reached Redis: handled as pushed (the fence below still decides).
      }
      try {
        const reply = await replyBy(conn, replyKey, notAfter);
        if (reply !== null) return resultOf(reply, parsed);
        const won = await conn.set(
          claimKey,
          ZALO_SEND_CLAIM_CORE,
          'EX',
          ZALO_SEND_CLAIM_TTL_S,
          'NX',
        );
        if (won === 'OK') {
          await conn.lrem(cmdKey, 1, payload).catch(() => undefined); // best effort: it is fenced
          return NOT_ACCEPTED;
        }
        // Lost the fence: a `core` claim is another run's (never sendable); a `gateway`
        // claim means the gateway took it, so wait for its reply.
        if ((await conn.get(claimKey)) === ZALO_SEND_CLAIM_CORE) return NOT_ACCEPTED;
      } catch {
        return NO_RESULT;
      }
    }
    try {
      const reply = await replyBy(conn, replyKey, started + Math.max(timing.resultMs, POLL_MS));
      return reply !== null ? resultOf(reply, parsed) : NO_RESULT;
    } catch {
      return NO_RESULT;
    }
  } finally {
    if (conn.status === 'ready') await conn.quit().catch(() => conn.disconnect());
    else conn.disconnect();
  }
}
