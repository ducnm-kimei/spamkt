// Send outcome -> `queued` row (S2-14c; CLAUDE.md invariants 4, 6, 7): sent -> applySentResult;
// temporary / not_connected / rate_limited (retryable) or not accepted -> retry with backoff while
// under SEND_AUTO_ATTEMPTS and inside SEND_RETRY_WINDOW_MS, else failed; failed unknown or no result
// -> unknown (never resent, the echo reconciles it, #63); any other code -> failed. A real change of
// send_status writes one message.status_changed (ids and codes only). A campaign message's
// recipient follows in the same transaction (S6-10a), locked before the message row.
// The SDK's numeric code of a failed attempt goes to messages.send_sdk_code only (S35-02), never to
// the event; it changes no decision.
import { MAX_SEND_ATTEMPTS, RETRYABLE_SEND_ERRORS, type SendResult } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import type { LockedAccount } from '../../channel/inbound/ingest.js';
import { MESSAGE_STATUS_CHANGED_EVENT, writeChatEvent } from '../chat-events.js';
import {
  lockRecipientOfMessage,
  settleCampaignRecipient,
} from '../../campaign/campaign-outcome.repository.js';
import { applySentResult } from '../inbound/echo-merge.js';
import { clearPreviewIfLast } from '../inbound/thread.repository.js';

export const SEND_AUTO_ATTEMPTS = 5;
export const SEND_RETRY_WINDOW_MS = 30 * 60_000;
/** A campaign retry also waits for its turn among strangers (one every 5 minutes): that wait must not
 * fail it. The campaign rules are rechecked at every attempt. */
export const CAMPAIGN_RETRY_WINDOW_MS = 2 * 3_600_000;
/** How long after its job was added a message of `origin` may still be retried or settled. */
export const retryWindowMs = (origin: string) =>
  origin === 'campaign' ? CAMPAIGN_RETRY_WINDOW_MS : SEND_RETRY_WINDOW_MS;
export const SEND_RETRY_BASE_MS = 30_000;
export const SEND_RETRY_MAX_MS = 5 * 60_000;

type SentResult = Extract<SendResult, { status: 'sent' }>;
type RetryableCode = (typeof RETRYABLE_SEND_ERRORS)[number];
/** The gateway's answer (restated here: only the processor imports the client). */
export type SendOutcome =
  { kind: 'result'; result: SendResult } | { kind: 'not_accepted' } | { kind: 'no_result' };
export type SendDecision =
  | { action: 'sent'; result: SentResult }
  | { action: 'retry'; code: RetryableCode; delayMs: number; sdkCode?: number }
  | { action: 'failed'; code: string; sdkCode?: number }
  | { action: 'unknown'; sdkCode?: number };
/** A message row: `sentAt` is its partition key as read from the database. */
export type SendTarget = { id: string; sentAt: string; conversationId: string };

const isRetryable = (code: string): code is RetryableCode =>
  (RETRYABLE_SEND_ERRORS as readonly string[]).includes(code);
/** Backoff after `attemptsMade` attempts: 30 s, 60 s, 120 s, 240 s, then capped at 5 minutes. */
export const retryDelayMs = (attemptsMade: number) =>
  Math.min(SEND_RETRY_MAX_MS, SEND_RETRY_BASE_MS * 2 ** Math.max(0, attemptsMade - 1));

/** The decision for one outcome; `attemptsMade` counts this attempt (pure). */
export function decideSendOutcome(
  outcome: SendOutcome,
  ctx: { attemptsMade: number; addedAt: number; now: number; windowMs?: number },
): SendDecision {
  const result = outcome.kind === 'result' ? outcome.result : undefined;
  if (result?.status === 'sent') return { action: 'sent', result };
  const sdk: { sdkCode?: number } =
    result?.sdkCode === undefined ? {} : { sdkCode: result.sdkCode };
  if (outcome.kind === 'no_result' || result?.error === 'unknown')
    return { action: 'unknown', ...sdk };
  const code = result?.error ?? 'not_connected';
  if (!isRetryable(code) || result?.retryable === false) return { action: 'failed', code, ...sdk };
  const delayMs = retryDelayMs(ctx.attemptsMade);
  const again =
    ctx.attemptsMade < SEND_AUTO_ATTEMPTS &&
    ctx.attemptsMade < MAX_SEND_ATTEMPTS &&
    ctx.now + delayMs < ctx.addedAt + (ctx.windowMs ?? SEND_RETRY_WINDOW_MS);
  return again ? { action: 'retry', code, delayMs, ...sdk } : { action: 'failed', code, ...sdk };
}

const ISO_SENT_AT = sql`to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
/** Without `sdkCode` the stored one stays: an expired job keeps its last attempt's code (each claim
 * clears it, so it is never an older attempt's). */
async function finish(
  tx: Tx,
  msg: SendTarget,
  status: 'failed' | 'unknown',
  code: string,
  sdkCode?: number,
) {
  // The campaign recipient before the message row (lock order, campaign-outcome.repository.ts).
  await lockRecipientOfMessage(tx, msg.id);
  const { rows } = await tx.execute<{ sentAt: string; origin: string }>(sql`UPDATE messages
    SET send_status = ${status}, send_error = ${code},
      send_sdk_code = coalesce(${sdkCode ?? null}::int, send_sdk_code), updated_at = now()
    WHERE id = ${msg.id}::uuid AND sent_at = ${msg.sentAt}::timestamptz AND send_status = 'queued'
    RETURNING ${ISO_SENT_AT} AS "sentAt", origin`);
  const changed = rows[0];
  const { id: messageId, conversationId } = msg;
  if (changed) {
    await writeChatEvent(tx, MESSAGE_STATUS_CHANGED_EVENT, {
      conversationId,
      messageId,
      sentAt: changed.sentAt,
      status,
      error: code,
    });
    await settleCampaignRecipient(tx, messageId);
    // Hidden from the thread (message-page.repository.ts), so not in the list preview either.
    if (changed.origin === 'campaign') await clearPreviewIfLast(tx, conversationId, messageId);
  }
}

/** `queued` -> `failed` with `code` (also `channel_removed`, and an expired job's last error). */
export const markSendFailed = (tx: Tx, msg: SendTarget, code: string, sdkCode?: number) =>
  finish(tx, msg, 'failed', code, sdkCode);
/** `queued` -> `unknown` (never resent: the echo reconciles it, #63). */
export const markSendUnknown = (tx: Tx, msg: SendTarget, sdkCode?: number) =>
  finish(tx, msg, 'unknown', 'unknown', sdkCode);

/** Applies a decision to the row; only a `queued` row changes (a re-delivery changes nothing). */
export async function applySendDecision(
  tx: Tx,
  msg: SendTarget,
  account: LockedAccount,
  decision: SendDecision,
): Promise<void> {
  switch (decision.action) {
    case 'sent':
      // Same lock as the echo handler (ingest lockAccount): result and echo then merge in order,
      // whichever lands first (invariant 5), instead of both creating a visible row.
      await tx.execute(sql`SELECT 1 FROM channel_accounts WHERE id = ${account.id}::uuid
        FOR NO KEY UPDATE`);
      // applySentResult locks and settles the campaign recipient (also for the echo path).
      await applySentResult(tx, account, decision.result);
      return;
    case 'retry': // its code replaces the processor's in-flight marker: a new attempt may follow
      await tx.execute(sql`UPDATE messages SET send_error = ${decision.code},
          send_sdk_code = ${decision.sdkCode ?? null}::int, updated_at = now()
        WHERE id = ${msg.id}::uuid AND sent_at = ${msg.sentAt}::timestamptz
          AND send_status = 'queued'`);
      return;
    case 'failed':
      return markSendFailed(tx, msg, decision.code, decision.sdkCode);
    case 'unknown':
      return markSendUnknown(tx, msg, decision.sdkCode);
  }
}
