// Owner 30/12/2026; CLAUDE.md invariants 1, 6; decisions/2026-12-30-campaign-stranger-pace.md. When
// staff resume a broadcast, the recipients it did not reach go back to pending, fed before the new
// ones. The old message stays as it is (history); the resend is a message of its own.
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { writtenSince } from './campaign-prior.js';

/** Resends per recipient: an unconfirmed message may still have arrived, so never again and again. */
export const MAX_CAMPAIGN_RESENDS = 1;
/** A late echo may still confirm a message this young. */
const SETTLE_MS = 5 * 60_000;
/** Failures of a message that certainly never left, worth another try. */
const RETRYABLE = sql`('not_connected', 'temporary', 'rate_limited')`;
/** Zalo's refusals (its CHATTABLE_RESULT codes) that a resend meets again: the recipient's own
 * settings, a closed account, or the content. 127 (sending too fast) is not one of them. */
const FINAL_CODES = sql`(119, 120, 121, 122, 123, 124, 125, 126, 128, 129, 130, 136)`;

/** Sends the unreached recipients of a broadcast back to pending; returns how many. The caller holds
 * the campaign row lock. Left out: a confirmed message, a refusal that would repeat, a recipient
 * already resent, and a thread where anyone wrote after the failed message. The first message moves
 * to prior_*; at their turn it is checked again (resendIsMoot), with every campaign rule. */
export async function requeueUnreached(tx: Tx, campaignId: string): Promise<number> {
  const result = await tx.execute(sql`UPDATE campaign_recipients r SET status = 'pending',
      prior_message_id = r.message_id, prior_message_sent_at = r.message_sent_at,
      prior_queued_at = CASE WHEN r.status = 'sent' THEN r.queued_at END,
      reason_code = NULL, message_id = NULL, message_sent_at = NULL, queued_at = NULL,
      decided_at = NULL, resend_count = r.resend_count + 1, updated_at = clock_timestamp()
    FROM messages m
    WHERE r.campaign_id = ${campaignId}::uuid AND r.enrollment_id IS NULL
      AND r.resend_count < ${MAX_CAMPAIGN_RESENDS} AND r.replied_at IS NULL
      AND m.tenant_id = r.tenant_id AND m.id = r.message_id AND m.sent_at = r.message_sent_at
      AND m.zalo_msg_id IS NULL AND m.cli_msg_id IS NULL
      AND ((r.status = 'sent' AND m.send_status = 'unknown'
          AND (m.send_sdk_code IS NULL OR m.send_sdk_code NOT IN ${FINAL_CODES})
          AND m.updated_at < now() - ${SETTLE_MS}::int * interval '1 millisecond')
        OR (r.status = 'failed' AND m.send_status = 'failed' AND m.send_error IN ${RETRYABLE}))
      AND NOT ${writtenSince('m')}`);
  return result.rowCount ?? 0;
}

/** The audience of the campaign changed: those already messaged belong to the old one and must not
 * get the new content on a later resume. */
export async function closeResends(tx: Tx, campaignId: string): Promise<void> {
  await tx.execute(sql`UPDATE campaign_recipients SET resend_count = ${MAX_CAMPAIGN_RESENDS},
      updated_at = clock_timestamp()
    WHERE campaign_id = ${campaignId}::uuid AND message_id IS NOT NULL
      AND resend_count < ${MAX_CAMPAIGN_RESENDS}`);
}
