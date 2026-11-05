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

/**
 * Sends `command` (attempt index 0..ZALO_SEND_MAX_ATTEMPT) through the gateway exactly once.
 * `redis` must be a connection dedicated to the caller: BLPOP blocks it (its commandTimeout, when
 * set, is raised above the waits). Safe to re-run for the same attempt (a re-delivered job): a
 * `gateway` claim only waits for the stored reply, a `core` claim answers `not_accepted`, neither
 * pushes again. The command is RPUSHed and the gateway BRPOPs (LIFO across commands): harmless
 * because at most one command per account is in flight (the send queue's concurrency is 1).
 * Rejects on a Redis error before the push (the command was certainly not sent); after the push
 * every failure is `no_result` (it may have been sent).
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
  const started = Date.now();
  const waitMs = Math.max(timing.acceptMs, timing.resultMs);
  if (redis.options.commandTimeout !== undefined)
    redis.options.commandTimeout = Math.max(redis.options.commandTimeout, waitMs + 1_000);
  const claim = await redis.get(claimKey);
  if (claim === ZALO_SEND_CLAIM_CORE) return NOT_ACCEPTED;
  const pushed = claim !== ZALO_SEND_CLAIM_GATEWAY;
  if (pushed) {
    const request: ZaloSendRequest = { version: 1, attempt, command: parsed };
    const payload = JSON.stringify(request);
    await redis.rpush(cmdKey, payload);
    try {
      const reply = await redis.blpop(replyKey, timing.acceptMs / 1_000);
      if (reply) return resultOf(reply[1], parsed);
      const won = await redis.set(
        claimKey,
        ZALO_SEND_CLAIM_CORE,
        'EX',
        ZALO_SEND_CLAIM_TTL_S,
        'NX',
      );
      if (won === 'OK') {
        await redis.lrem(cmdKey, 1, payload).catch(() => undefined); // best effort: it is fenced
        return NOT_ACCEPTED;
      }
    } catch {
      return NO_RESULT;
    }
  }
  try {
    const remainingMs = Math.max(timing.resultMs - (Date.now() - started), 100);
    const reply = await redis.blpop(replyKey, remainingMs / 1_000);
    return reply ? resultOf(reply[1], parsed) : NO_RESULT;
  } catch {
    return NO_RESULT;
  }
}
