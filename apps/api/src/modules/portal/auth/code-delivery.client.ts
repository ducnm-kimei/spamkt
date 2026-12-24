// The core end of the portal code delivery (S11-04c; CLAUDE.md invariants 5, 6, 7): push one sealed
// verification command for the gateway of the sender account, wait for its reply and fence the
// attempt, as the chat send path does (protocol in packages/shared/src/zalo-streams.ts; each code id
// is one attempt, so there is no attempt index). Only the importers listed in
// test/send-path-boundary.test.ts (the remote dispatcher and the conversation code service) may import this file
// (test/send-path-boundary.test.ts). No logging, no database: never call it inside a transaction.
// The envelope carries ids and a sealed blob; the code and the uid never reach Redis in the clear.
import {
  type SendResult,
  sendResultSchema,
  ZALO_SEND_ACCEPT_MS,
  ZALO_SEND_CLAIM_CORE,
  ZALO_SEND_CLAIM_GATEWAY,
  ZALO_SEND_CLAIM_TTL_S,
  ZALO_SEND_RESULT_WAIT_MS,
  ZALO_VERIFY_COMMAND_TTL_S,
  zaloVerifyBinding,
  zaloVerifyClaimKey,
  zaloVerifyCommandKey,
  zaloVerifyReplyKey,
  zaloVerifyRequestSchema,
  type ZaloVerifyRequest,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';

/** `not_accepted`: the core holds the fence, the gateway can never send it (nothing went out).
 * `no_result`: the gateway may have sent it; the caller never treats it as "not sent". */
export type DeliveryOutcome =
  { kind: 'result'; result: SendResult } | { kind: 'not_accepted' } | { kind: 'no_result' };

/** How a delivery ended for the caller: 'unknown' is never treated as "not sent". */
export function classifyDelivery(outcome: DeliveryOutcome): 'sent' | 'not_sent' | 'unknown' {
  if (outcome.kind === 'not_accepted') return 'not_sent'; // the core fenced it: it never goes out
  if (outcome.kind === 'no_result') return 'unknown'; // the gateway may have sent it
  const { result } = outcome;
  if (result.status === 'sent') return 'sent';
  return result.error === 'unknown' ? 'unknown' : 'not_sent';
}

export interface DeliveryInput {
  readonly tenantId: string;
  readonly channelAccountId: string;
  /** The verification code id: the command id and the `externalMessageId` of the reply. */
  readonly requestId: string;
  /** Envelope of `{code, uid}` under `zaloVerifyBinding(requestId)`. */
  readonly sealed: Buffer;
}

export interface DeliveryTiming {
  acceptMs: number;
  resultMs: number;
}
const DEFAULT_TIMING: DeliveryTiming = {
  acceptMs: ZALO_SEND_ACCEPT_MS,
  resultMs: ZALO_SEND_RESULT_WAIT_MS,
};

// Bounded per-call connection (as the chat send path): every command fails within a bounded time.
const CONNECTION_OPTIONS = {
  maxRetriesPerRequest: 1,
  commandTimeout: 5_000,
  enableOfflineQueue: true,
} as const;
const POLL_MS = 100;
const NO_RESULT: DeliveryOutcome = { kind: 'no_result' };
const NOT_ACCEPTED: DeliveryOutcome = { kind: 'not_accepted' };
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function resultOf(value: string, input: DeliveryInput): DeliveryOutcome {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    return NO_RESULT;
  }
  const parsed = sendResultSchema.safeParse(raw);
  if (!parsed.success) return NO_RESULT;
  const result = parsed.data;
  // A reply that is not this command's is no proof of "not sent": the gateway may have sent it.
  return same(result.tenantId, input.tenantId) &&
    same(result.channelAccountId, input.channelAccountId) &&
    same(result.externalMessageId, input.requestId)
    ? { kind: 'result', result }
    : NO_RESULT;
}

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

function envelopeOf(input: DeliveryInput, notAfter: number): ZaloVerifyRequest {
  const parsed = zaloVerifyRequestSchema.safeParse({
    version: 1,
    requestId: input.requestId.toLowerCase(),
    tenantId: input.tenantId.toLowerCase(),
    channelAccountId: input.channelAccountId.toLowerCase(),
    notAfter,
    sealed: input.sealed.toString('base64'),
  });
  if (!parsed.success) throw new TypeError('invalid verification payload');
  return parsed.data;
}

/**
 * Asks the gateway of `channelAccountId` to send the code of `requestId` at most once. `redis` is
 * only a template: each call opens its own connection (`duplicate`) and closes it before returning.
 * Safe to call again for the same code: a `gateway` claim only waits for the stored reply, a `core`
 * claim answers `not_accepted`, neither pushes again. The command is LPUSHed and the gateway BRPOPs
 * (FIFO); `notAfter` (push time + acceptMs) is the time past which the gateway drops it unsent.
 * Throws TypeError for a malformed id or payload before any I/O. A Redis error before the push is
 * `not_accepted` (certainly not sent); from the push on the attempt is handled as pushed (a failed
 * push may still have reached Redis): wait for a reply, then fence; a later Redis error is
 * `no_result`.
 */
export async function deliverCode(
  redis: Redis,
  input: DeliveryInput,
  timing: DeliveryTiming = DEFAULT_TIMING,
): Promise<DeliveryOutcome> {
  zaloVerifyBinding(input.requestId); // TypeError on a bad id
  envelopeOf(input, Date.now() + timing.acceptMs); // TypeError on a bad payload
  const cmdKey = zaloVerifyCommandKey(input.channelAccountId.toLowerCase());
  const claimKey = zaloVerifyClaimKey(
    input.channelAccountId.toLowerCase(),
    input.requestId.toLowerCase(),
  );
  const replyKey = zaloVerifyReplyKey(
    input.channelAccountId.toLowerCase(),
    input.requestId.toLowerCase(),
  );
  const conn = redis.duplicate(CONNECTION_OPTIONS);
  conn.on('error', () => undefined); // awaited commands report failures
  try {
    const started = Date.now();
    let claim: string | null;
    try {
      claim = await conn.get(claimKey);
    } catch {
      return NOT_ACCEPTED; // nothing was pushed
    }
    if (claim === ZALO_SEND_CLAIM_CORE) return NOT_ACCEPTED;
    if (claim !== ZALO_SEND_CLAIM_GATEWAY) {
      const notAfter = Date.now() + timing.acceptMs;
      const payload = JSON.stringify(envelopeOf(input, notAfter));
      try {
        await conn.multi().lpush(cmdKey, payload).expire(cmdKey, ZALO_VERIFY_COMMAND_TTL_S).exec();
      } catch {
        // It may have reached Redis: handled as pushed (the fence below still decides).
      }
      try {
        const reply = await replyBy(conn, replyKey, notAfter);
        if (reply !== null) return resultOf(reply, input);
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
        // Lost the fence: a `core` claim is another run's (never sendable); a `gateway` claim
        // means the gateway took it, so wait for its reply.
        if ((await conn.get(claimKey)) === ZALO_SEND_CLAIM_CORE) return NOT_ACCEPTED;
      } catch {
        return NO_RESULT;
      }
    }
    try {
      const reply = await replyBy(conn, replyKey, started + Math.max(timing.resultMs, POLL_MS));
      return reply !== null ? resultOf(reply, input) : NO_RESULT;
    } catch {
      return NO_RESULT;
    }
  } finally {
    if (conn.status === 'ready') await conn.quit().catch(() => conn.disconnect());
    else conn.disconnect();
  }
}
