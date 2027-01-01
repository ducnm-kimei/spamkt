// S6-10a/S7-07a; CLAUDE.md invariants 1, 6, 8; erd.md decision 46. A campaign recipient follows the
// final message send_status inside the caller's withTenant: sent or unknown -> sent (unknown is
// never resent, decision 46), failed -> failed(send_error). Only a `queued` row changes (a recipient
// the S6-09c recheck skipped stays skipped). A running campaign with no recipient left pending or
// queued, and no uploaded list still bringing customers (listMayGrow), completes only for a broadcast (system transition, audit campaign.stopped reason
// completed); continuous campaigns end only at ends_at.
// Lock order of a settle (send result, failed/unknown finish, echo merge): the caller's account
// lock (send result and echo only, unchanged) -> campaign_recipients FOR UPDATE of the message
// (lockRecipientOfMessage) -> messages UPDATE -> conversations -> the recipient UPDATE. The
// recipient comes before the message row because prepareCampaignSend / recheckCampaignRetry lock
// customer -> campaign_recipients FOR UPDATE -> user threads -> messages: both sides then queue on
// the recipient row first and never wait on each other in opposite order (no deadlock). The feed
// tick, evaluateCampaign and completeIfFinished (kept for tests and callers outside the settle
// paths; no src caller today) lock campaigns FOR UPDATE first, then recipient rows. No new lock on
// channel_accounts (zalo-channel gotcha #456).
// S6-10b (Q-53 (a), decision 45): after every final result, and on every feed tick, a running
// campaign is evaluated under its row lock (campaigns FOR UPDATE first, then recipients, the order
// of prepareCampaignSend and the feed): more than the threshold % failed or unknown (S35-02: a
// `sent` recipient whose message is unknown, derived at read time) among its newest
// AUTO_PAUSE_WINDOW results (at least AUTO_PAUSE_MIN_RESULTS; not_connected / channel_removed not
// counted) moves it running -> auto_paused(error_rate) once (CAS on version), and its queued
// recipients without a message go back to pending; else it may complete.
// S6-10c (Q-53 (a), Q-19 (a), decision 49): pauseRunningCampaigns moves every running campaign of
// an account (channel_down) or of the tenant (tenant_suspended) to auto_paused, locking campaigns
// FOR UPDATE one by one in id order while the caller holds no campaign lock. A final result
// failed not_connected / channel_removed pauses every running campaign of its account (the feed
// tick never reads old results for this: it checks the account itself).
import { AUTO_PAUSE_WINDOW, decideAutoPause } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { CAMPAIGN_PROJECTION, type CampaignRow, campaignRowOf } from './campaign.repository.js';
import { feedRules } from './campaign-feed.repository.js';
import { listMayGrow } from './campaign-list-follow.repository.js';
import { applyCampaignTransition } from './campaign-transition.repository.js';
import { recipientUnknownSql } from './campaign-unknown.js';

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
  return row !== undefined && completeLocked(tx, row);
}

/** Whether a recipient of the campaign is still pending or queued (work left to send or settle). */
async function hasWorkLeft(tx: Tx, campaignId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (SELECT 1
    FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid
      AND status IN ('pending', 'queued')) AS found`);
  return rows[0]?.found !== false;
}

/** completeIfFinished on a campaign row the caller already locked FOR UPDATE. */
async function completeLocked(tx: Tx, row: CampaignRow): Promise<boolean> {
  if (row.kind !== 'broadcast') return false;
  if (row.status !== 'running') return false;
  if (await hasWorkLeft(tx, row.id)) return false;
  if (await listMayGrow(tx, row)) return false;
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

/** Failed results that say nothing about the campaign (the account was down or removed). */
export const NOT_COUNTED = ['not_connected', 'channel_removed'] as const;

/** The campaign's newest AUTO_PAUSE_WINDOW results, newest first (NOT_COUNTED left out), decided
 * after the campaign last entered running (any from_status: a resume, or scheduled -> running after
 * an edit sent a paused campaign back to approval), so the results that paused it do not pause it
 * again on the first tick after it runs again. Never entered running: no lower bound. A `sent`
 * recipient whose message is still unknown reads `unknown`. */
export async function recentResults(
  tx: Tx,
  campaignId: string,
): Promise<('sent' | 'failed' | 'unknown')[]> {
  const excluded = sql.join(
    NOT_COUNTED.map((c) => sql`${c}`),
    sql`, `,
  );
  const { rows } = await tx.execute<{ status: 'sent' | 'failed' | 'unknown' }>(sql`SELECT
      CASE WHEN r.status = 'failed' THEN 'failed'
        WHEN ${recipientUnknownSql('r')} THEN 'unknown' ELSE 'sent' END AS status
    FROM campaign_recipients r WHERE r.campaign_id = ${campaignId}::uuid
      AND (r.status = 'sent' OR (r.status = 'failed' AND r.reason_code NOT IN (${excluded})))
      -- A deactivated recipient (Zalo 126) or one refusing strangers (122) says nothing about the
      -- account or the content.
      AND NOT EXISTS (SELECT 1 FROM messages dm WHERE dm.tenant_id = r.tenant_id
        AND dm.id = r.message_id AND dm.sent_at = r.message_sent_at AND dm.send_sdk_code IN (122, 126))
      AND r.decided_at > COALESCE((SELECT max(h.created_at) FROM campaign_status_history h
        WHERE h.campaign_id = ${campaignId}::uuid AND h.to_status = 'running'),
        '-infinity'::timestamptz)
    ORDER BY r.decided_at DESC, r.id DESC LIMIT ${AUTO_PAUSE_WINDOW}`);
  return rows.map((r) => r.status);
}

/** running -> auto_paused(reason), system actor (history, outbox, audit campaign.stopped); its
 * queued recipients without a message go back to pending (nothing more is sent; a recipient whose
 * message exists is settled by its job, whose recheck waits while paused). The caller holds the
 * campaign row lock; a stale row fails the version CAS (VERSION_CONFLICT). */
export async function autoPauseCampaign(
  tx: Tx,
  row: CampaignRow,
  reason: 'error_rate' | 'channel_down' | 'tenant_suspended',
): Promise<void> {
  await applyCampaignTransition(tx, audit, {
    row,
    to: 'auto_paused',
    version: row.version,
    actorUserId: null,
    reasonCode: reason,
    set: [sql`pause_reason = ${reason}, paused_at = clock_timestamp(), paused_by = NULL`],
    audit: { action: 'campaign.stopped', after: { reason } },
  });
  await tx.execute(sql`UPDATE campaign_recipients SET status = 'pending', queued_at = NULL,
      updated_at = clock_timestamp()
    WHERE campaign_id = ${row.id}::uuid AND status = 'queued' AND message_id IS NULL`);
}

/** running -> auto_paused(reason) for every running campaign of the account or of the caller's
 * tenant, in id order, each under its row lock (the caller holds no campaign lock). Returns how
 * many this call paused (0 when none is running, or another tenant's account under RLS). */
export async function pauseRunningCampaigns(
  tx: Tx,
  scope: { accountId: string } | { tenant: true },
  reason: 'channel_down' | 'tenant_suspended',
): Promise<number> {
  const onAccount =
    'accountId' in scope ? sql`AND channel_account_id = ${scope.accountId}::uuid` : sql``;
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM campaigns
    WHERE status = 'running' ${onAccount} ORDER BY id`);
  let paused = 0;
  for (const { id } of rows) {
    const row = await lockCampaign(tx, id);
    if (row?.status !== 'running') continue;
    await autoPauseCampaign(tx, row, reason);
    paused += 1;
  }
  return paused;
}

/** Evaluates a running campaign under its row lock: auto-pause on the rate of failed plus unknown
 * results (the tighter of the snapshot and the tenant's rules), else completion. Not running (or
 * another tenant's id, invisible under RLS): 'none'. */
export async function evaluateCampaign(
  tx: Tx,
  campaignId: string,
): Promise<'paused' | 'completed' | 'none'> {
  const row = await lockCampaign(tx, campaignId);
  if (row?.status !== 'running') return 'none';
  const rules = await feedRules(tx, row);
  const decision = decideAutoPause({
    results: await recentResults(tx, campaignId),
    thresholdPct: rules.autoPauseErrorPct,
    channelDown: false,
    tenantSuspended: false,
  });
  if (decision.pause) {
    await autoPauseCampaign(tx, row, 'error_rate');
    return 'paused';
  }
  return (await completeLocked(tx, row)) ? 'completed' : 'none';
}

/** evaluateCampaign for the campaign of `messageId` (none for a staff message: a no-op). A
 * recipient failed not_connected / channel_removed (the account was down or removed) instead pauses
 * every running campaign of its account channel_down (S6-10c). */
export async function evaluateCampaignOfMessage(tx: Tx, messageId: string): Promise<void> {
  const { rows } = await tx.execute<{
    campaign: string;
    status: string;
    reason: string | null;
    account: string;
  }>(sql`SELECT campaign_id::text AS campaign, status, reason_code AS reason,
      channel_account_id::text AS account
    FROM campaign_recipients WHERE message_id = ${messageId}::uuid`);
  const r = rows[0];
  if (r === undefined) return;
  // S6-11c: one best-effort realtime nudge per message (the fan-out coalesces them), written in
  // this evaluation's own tx after the result committed; the caller swallows a failure here.
  // Status changes are covered by campaign.status_changed.
  await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
    VALUES (${uuidv5(`${messageId.toLowerCase()}/campaign-progress`, uuidv5.URL)}::uuid,
      current_setting('app.tenant_id')::uuid, 'campaign.progress', 1,
      ${JSON.stringify({ campaignId: r.campaign })}::jsonb)
    ON CONFLICT DO NOTHING`);
  if (r.status === 'failed' && (NOT_COUNTED as readonly (string | null)[]).includes(r.reason)) {
    await pauseRunningCampaigns(tx, { accountId: r.account }, 'channel_down');
    return;
  }
  await evaluateCampaign(tx, r.campaign);
}
