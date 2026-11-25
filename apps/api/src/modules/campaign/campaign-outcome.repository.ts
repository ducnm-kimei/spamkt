// S6-10a; CLAUDE.md invariants 1, 6, 8; erd.md decision 46. A campaign recipient follows the final
// send_status of its message, inside the caller's withTenant: sent or unknown -> sent (unknown is
// never resent, decision 46), failed -> failed(send_error). Only a `queued` row changes (a recipient
// the S6-09c recheck skipped stays skipped). A running campaign with no recipient left pending or
// queued completes (system transition, audit campaign.stopped reason completed).
// Lock order of a settle (send result, failed/unknown finish, echo merge): the caller's account
// lock (send result and echo only, unchanged) -> campaign_recipients FOR UPDATE of the message
// (lockRecipientOfMessage) -> messages UPDATE -> conversations -> the recipient UPDATE. The
// recipient comes before the message row because prepareCampaignSend / recheckCampaignRetry lock
// customer -> campaign_recipients FOR UPDATE -> user threads -> messages: both sides then queue on
// the recipient row first and never wait on each other in opposite order (no deadlock). The feed
// tick locks only recipient rows. completeIfFinished locks campaigns FOR UPDATE -> recipients in
// its own transaction. No new lock on channel_accounts (zalo-channel gotcha #456).
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { CAMPAIGN_PROJECTION, type CampaignRow, campaignRowOf } from './campaign.repository.js';
import { applyCampaignTransition } from './campaign-transition.repository.js';

const audit = new AuditWriter();

/** The SET of a settle and the guard on the joined message (`m`): the message row the recipient
 * points to (partition key included) with a final send_status. */
const SETTLE = sql`status = CASE WHEN m.send_status = 'failed' THEN 'failed' ELSE 'sent' END,
    reason_code = CASE WHEN m.send_status = 'failed' THEN coalesce(m.send_error, 'temporary') END,
    decided_at = clock_timestamp(), updated_at = clock_timestamp()`;
const FINAL = sql`m.id = r.message_id AND m.sent_at = r.message_sent_at
    AND m.send_status IN ('sent', 'failed', 'unknown')`;

/** Locks the campaign recipient of `messageId` (none for a staff message: a no-op). Called before
 * the first UPDATE of that messages row in every path that ends in settleCampaignRecipient. */
export async function lockRecipientOfMessage(tx: Tx, messageId: string): Promise<void> {
  await tx.execute(sql`SELECT 1 FROM campaign_recipients WHERE message_id = ${messageId}::uuid
    FOR UPDATE`);
}

/** Settles the queued recipient of `messageId` from its message (same transaction as the final
 * send_status). Returns the campaign id changed, null when there is none (a staff message, a
 * recipient no longer queued, a message of another tenant, a message not final yet). */
export async function settleCampaignRecipient(tx: Tx, messageId: string): Promise<string | null> {
  const { rows } = await tx.execute<{ campaign: string }>(sql`UPDATE campaign_recipients r
    SET ${SETTLE}
    FROM messages m
    WHERE r.message_id = ${messageId}::uuid AND r.status = 'queued' AND ${FINAL}
    RETURNING r.campaign_id::text AS campaign`);
  return rows[0]?.campaign ?? null;
}

/** Settles every queued recipient of the campaign whose message is already final (a safety net: every
 * path that makes a message final settles it itself). Returns the rows changed. */
export async function syncSettledRecipients(tx: Tx, campaignId: string): Promise<number> {
  const result = await tx.execute(sql`UPDATE campaign_recipients r
    SET ${SETTLE}
    FROM messages m
    WHERE r.campaign_id = ${campaignId}::uuid AND r.status = 'queued'
      AND r.message_id IS NOT NULL AND ${FINAL}`);
  return result.rowCount ?? 0;
}

/** Whether a recipient of the campaign is still queued with its message (its result not settled). */
export async function hasUnsettledRecipients(tx: Tx, campaignId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (SELECT 1
    FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid
      AND status = 'queued' AND message_id IS NOT NULL) AS found`);
  return rows[0]?.found === true;
}

export const lockCampaign = (tx: Tx, id: string): Promise<CampaignRow | undefined> =>
  campaignRowOf(
    tx,
    sql`SELECT ${CAMPAIGN_PROJECTION} FROM campaigns WHERE id = ${id}::uuid FOR UPDATE`,
  );

/** running -> completed when no recipient is pending or queued (system actor). True when this call
 * completed it; false otherwise (not running, work left, or already completed). */
export async function completeIfFinished(tx: Tx, campaignId: string): Promise<boolean> {
  const row = await lockCampaign(tx, campaignId);
  if (row?.status !== 'running') return false;
  const { rows } = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (SELECT 1
    FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid
      AND status IN ('pending', 'queued')) AS found`);
  if (rows[0]?.found !== false) return false;
  await applyCampaignTransition(tx, audit, {
    row,
    to: 'completed',
    version: row.version,
    actorUserId: null,
    reasonCode: 'completed',
    set: [sql`completed_at = clock_timestamp()`],
    audit: { action: 'campaign.stopped', after: { reason: 'completed' } },
  });
  return true;
}
