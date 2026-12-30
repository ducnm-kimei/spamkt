// CLAUDE.md invariants 1, 4, 6; erd.md decision 111. A recipient waiting for its resend keeps its
// earlier message in prior_*: a resend that will not go out gives it back, so the report and the
// timeline never lose a message that may have arrived.
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

const priorMessage = (value: SQL): SQL => sql`(SELECT ${value} FROM messages pm
  WHERE pm.tenant_id = campaign_recipients.tenant_id AND pm.id = campaign_recipients.prior_message_id
    AND pm.sent_at = campaign_recipients.prior_message_sent_at)`;
/** The recipient waits for its resend: nothing new was sent. */
const WAITING = sql`(message_id IS NULL AND prior_message_id IS NOT NULL)`;
const PRIOR_FAILED = sql`${priorMessage(sql`pm.send_status`)} = 'failed'`;

/** The SET of `UPDATE campaign_recipients` (no alias) that skips a recipient for `reason`, or, when
 * it waits for its resend, puts its earlier message and result back. Its old decision time stays:
 * auto-pause must not read it as a new result. */
export const skipSet = (reason: string, waiting: SQL = WAITING): SQL => sql`
  status = CASE WHEN NOT ${waiting} THEN 'skipped' WHEN ${PRIOR_FAILED} THEN 'failed' ELSE 'sent' END,
  reason_code = CASE WHEN NOT ${waiting} THEN ${reason}::text
    WHEN ${PRIOR_FAILED} THEN coalesce(${priorMessage(sql`pm.send_error`)}, 'temporary') END,
  decided_at = CASE WHEN ${waiting} THEN coalesce(${priorMessage(sql`pm.updated_at`)},
    clock_timestamp()) ELSE clock_timestamp() END,
  queued_at = CASE WHEN ${waiting} THEN coalesce(prior_queued_at, prior_message_sent_at)
    ELSE queued_at END,
  message_id = CASE WHEN ${waiting} THEN prior_message_id ELSE message_id END,
  message_sent_at = CASE WHEN ${waiting} THEN prior_message_sent_at ELSE message_sent_at END,
  prior_message_id = CASE WHEN ${waiting} THEN NULL ELSE prior_message_id END,
  prior_message_sent_at = CASE WHEN ${waiting} THEN NULL ELSE prior_message_sent_at END,
  prior_queued_at = CASE WHEN ${waiting} THEN NULL ELSE prior_queued_at END,
  updated_at = clock_timestamp()`;

/** A resend whose own message exists but certainly never left (its retry is dropped) gives the
 * earlier message back too. */
export const RESEND_NEVER_LEFT: SQL = sql`(prior_message_id IS NOT NULL)`;

/** The earlier message is confirmed by now (a late echo), or someone wrote in its thread or booked since: the
 * resend must not go out. The caller holds the thread's row lock. */
export async function resendIsMoot(tx: Tx, recipientId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ moot: boolean }>(sql`SELECT EXISTS (
    SELECT 1 FROM campaign_recipients r JOIN messages m ON m.tenant_id = r.tenant_id
      AND m.id = r.prior_message_id AND m.sent_at = r.prior_message_sent_at
    WHERE r.id = ${recipientId}::uuid
      AND (m.send_status = 'sent' OR m.zalo_msg_id IS NOT NULL OR m.cli_msg_id IS NOT NULL
        OR ${answeredSince('m', 'r')})) AS moot`);
  return rows[0]?.moot === true;
}

/** Anyone wrote in the thread of `message` after it, or the customer booked through the link the
 * campaign sent in it: `recipient` was reached. Both are aliases (trusted SQL). */
export const answeredSince = (message: string, recipient: string): SQL => {
  const m = sql.raw(message);
  const r = sql.raw(recipient);
  return sql`(EXISTS (SELECT 1 FROM messages later
    WHERE later.tenant_id = ${m}.tenant_id AND later.conversation_id = ${m}.conversation_id
      AND later.id <> ${m}.id AND later.id IS DISTINCT FROM ${r}.message_id
      AND later.sent_at >= ${m}.sent_at)
    OR EXISTS (SELECT 1 FROM booking_links bl JOIN appointments ap
        ON ap.tenant_id = bl.tenant_id AND ap.booking_link_id = bl.id AND ap.source = 'booking_link'
      WHERE bl.tenant_id = ${m}.tenant_id AND bl.conversation_id = ${m}.conversation_id
        AND bl.campaign_id = ${r}.campaign_id))`;
};
