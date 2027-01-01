// S6-09b; CLAUDE.md invariants 1, 6; erd.md decisions 42, 43. The feed step of the
// campaign.dispatch job, inside the caller's withTenant: one pending recipient per transaction is
// decided by decideRecipient and becomes skipped(reason) or queued + a campaign.send job on its
// account's send queue. No messages row here (decision 43: the send job creates it).
// Lock order: advisory lock of the account (a leaf: taken first, while no row lock is held) →
// campaigns FOR SHARE → the kept customer FOR NO KEY UPDATE → campaign_recipients. channel_accounts
// is read without a row lock (zalo-channel gotcha #456).
import {
  type CampaignAudienceOptions,
  type CampaignRules,
  decideRecipient,
  effectiveCampaignSettings,
  effectiveRules,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue, verifyAccount } from '../../platform/queue/index.js';
import { accountBelongsToTenant } from '../channel/channel-account.repository.js';
import { lockAccountFeed, lookupWaitMs } from '../channel/lookup-pace.js';
import { isCustomerOptedOut } from '../customer/opt-out.repository.js';
import type { CampaignRow } from './campaign.repository.js';
import {
  customerIsFriendSql,
  isCustomerAccountDisabled,
  isCustomerFriend,
  threadIsFriendSql,
} from './campaign-friend.js';
import { skipSet } from './campaign-prior.js';
import { ensureCampaignThread, knownUidSql, openableBy } from './campaign-thread.repository.js';
import { contactFacts, tenantCampaignSettings } from './segment-preview.repository.js';

/** Recipients queued on one account and still without a message (US-CMP-10). */
export const MAX_WAITING_PER_ACCOUNT = 20;
/** A queued recipient still without a message this long after queued_at has lost its campaign.send
 * job (or the job keeps failing): it is skipped send_expired and no longer holds a waiting slot, so
 * the feed can end (the job's own catch branches use the same bound). */
export const CAMPAIGN_QUEUED_MAX_MS = 24 * 3_600_000;
export const QUEUED_FRESH = sql`queued_at >= clock_timestamp()
  - ${CAMPAIGN_QUEUED_MAX_MS}::bigint * interval '1 millisecond'`;
/** send_error codes the gateway answers only when the command never left (keep in sync with
 * NOT_SENT of chat/send/send.processor.ts): any other failure may have reached Zalo. */
export const CAMPAIGN_NOT_SENT_CODES = [
  'not_connected',
  'temporary',
  'rate_limited',
  'invalid_command',
  'quote_unsupported',
] as const;
/** Recipients that count as a send toward the weekly cap and the not-yet-friend quota: queued or
 * sent, skipped send_expired while its message may still leave, failed after reaching Zalo. */
export const COUNTS_AS_SENT = (q: string) =>
  sql.raw(`(${q}status IN ('queued', 'sent')
    OR (${q}status = 'skipped' AND ${q}reason_code = 'send_expired' AND ${q}message_id IS NOT NULL)
    OR (${q}status = 'failed' AND ${q}reason_code NOT IN (${CAMPAIGN_NOT_SENT_CODES.map((c) => `'${c}'`).join(', ')})))`);
/** The times of the last 7 days (epoch ms) at which `customerId`'s merge lineage counts as messaged by
 * any campaign of the tenant (decision 42), the unconfirmed message before a resend included: it may
 * have arrived (decision 46). */
export async function weeklySendsMs(tx: Tx, customerId: string): Promise<number[]> {
  const lineage = sql`JOIN customers c ON c.tenant_id = q.tenant_id AND c.id = q.customer_id
    WHERE coalesce(c.merged_into_id, c.id) = ${customerId}::uuid`;
  const { rows } = await tx.execute<{ t: number }>(sql`SELECT
      (extract(epoch FROM q.queued_at) * 1000)::float8 AS t
    FROM campaign_recipients q ${lineage}
      AND ${COUNTS_AS_SENT('q.')} AND q.queued_at >= now() - interval '7 days'
    UNION ALL SELECT (extract(epoch FROM q.prior_queued_at) * 1000)::float8
    FROM campaign_recipients q ${lineage} AND q.prior_queued_at >= now() - interval '7 days'`);
  return msOf(rows);
}
/** Another profile of `customerId`'s merge lineage has a message of this campaign that may
 * have reached Zalo (same rule as the weekly cap), so the kept profile must not get it again. */
export async function lineageAlreadyReached(tx: Tx, campaignId: string, customerId: string) {
  const { rows } = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (
    SELECT 1 FROM campaign_recipients q JOIN customers c
      ON c.tenant_id = q.tenant_id AND c.id = q.customer_id
    WHERE q.campaign_id = ${campaignId}::uuid AND q.customer_id <> ${customerId}::uuid
      AND c.merged_into_id = ${customerId}::uuid
      AND ((q.message_id IS NOT NULL AND ${COUNTS_AS_SENT('q.')})
        OR q.prior_queued_at IS NOT NULL)) AS found`);
  return rows[0]?.found === true;
}

/** The account's campaign sends of the last 24 hours to friends, or to strangers (epoch ms). */
export async function recentSendsMs(tx: Tx, accountId: string, friend: boolean): Promise<number[]> {
  const { rows } = await tx.execute<{ t: number }>(sql`SELECT
      (extract(epoch FROM q.queued_at) * 1000)::float8 AS t
    FROM campaign_recipients q
    JOIN conversations cv ON cv.tenant_id = q.tenant_id AND cv.id = q.conversation_id
    WHERE q.channel_account_id = ${accountId}::uuid
      AND ${COUNTS_AS_SENT('q.')} AND q.queued_at >= now() - interval '24 hours'
      AND ${threadIsFriendSql(sql`cv.thread_id`, sql`q.channel_account_id`)} = ${friend}`);
  return msOf(rows);
}

/** Pending recipients read per feed tick, for each of friends and strangers. */
export const FEED_BATCH = 20;

/** The tighter of the approval snapshot and the tenant's current settings (decision 45). A snapshot
 * key that is missing or invalid reads as the platform bound, so the current setting decides it. */
export async function feedRules(
  tx: Tx,
  row: Pick<CampaignRow, 'rulesSnapshot'>,
): Promise<CampaignRules> {
  const current = effectiveCampaignSettings(await tenantCampaignSettings(tx));
  const snapshot = row.rulesSnapshot === null ? null : effectiveCampaignSettings(row.rulesSnapshot);
  return effectiveRules(snapshot, current);
}

/** A late echo may still confirm an unconfirmed message this young: its resend waits. */
const RESEND_SETTLE_MS = 5 * 60_000;

/** Recipients to resend come first (resend_count), then those found by a lookup.
 * Friends and strangers are read apart: a stranger waiting for their turn never holds back friends. */
export async function pendingRecipientIds(
  tx: Tx,
  campaignId: string,
  limit: number,
  friend: boolean,
): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT r.id::text AS id
    FROM campaign_recipients r JOIN campaigns c ON c.tenant_id = r.tenant_id AND c.id = r.campaign_id
    WHERE r.campaign_id = ${campaignId}::uuid AND r.status = 'pending' AND NOT ${NEEDS_LOOKUP}
      AND ${customerIsFriendSql(sql`r.customer_id`, sql`r.channel_account_id`, sql`r.conversation_id`)} = ${friend}
      AND (r.prior_message_id IS NULL OR NOT EXISTS (SELECT 1 FROM messages pm
        WHERE pm.tenant_id = r.tenant_id AND pm.id = r.prior_message_id
          AND pm.sent_at = r.prior_message_sent_at
          AND pm.send_status = 'unknown' AND pm.updated_at > now() - ${RESEND_SETTLE_MS}::int * interval '1 millisecond'))
    ORDER BY r.resend_count DESC, r.lookup_at IS NULL, r.id LIMIT ${limit}`);
  return rows.map((r) => r.id);
}

/** A pending recipient of a lookupUnknown campaign with neither a thread nor a known Zalo uid on the
 * account: the lookup step must find it first. A found one is fed before the others. */
const NEEDS_LOOKUP = sql`(c.lookup_unknown AND r.conversation_id IS NULL
  AND NOT ${knownUidSql(sql`r.customer_id`, sql`r.channel_account_id`)}
  AND NOT EXISTS (SELECT 1 FROM conversations cv WHERE cv.tenant_id = r.tenant_id
    AND cv.customer_id = r.customer_id AND cv.channel_account_id = r.channel_account_id
    AND cv.thread_type = 'user'))`;

/** The next recipient to look up: the least tried, then the one asked longest ago. */
export async function nextLookupRecipientId(tx: Tx, campaignId: string): Promise<string | null> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT r.id::text AS id
    FROM campaign_recipients r JOIN campaigns c ON c.tenant_id = r.tenant_id AND c.id = r.campaign_id
    WHERE r.campaign_id = ${campaignId}::uuid AND r.status = 'pending' AND ${NEEDS_LOOKUP}
    ORDER BY r.lookup_attempts, r.lookup_at NULLS FIRST, r.id LIMIT 1`);
  return rows[0]?.id ?? null;
}

/** Whether the campaign still has work for the feed: a recipient pending, or queued without a
 * message (campaign.send may send it back to pending: paused, outside the window, defer). One
 * statement on one snapshot covering both states, so a recipient moving queued -> pending between
 * two reads cannot be missed and the feed job never ends while one is left. */
export async function hasUnfinishedRecipients(tx: Tx, campaignId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (SELECT 1
    FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid
      AND (status = 'pending'
        OR (status = 'queued' AND message_id IS NULL AND ${QUEUED_FRESH}))) AS found`);
  return rows[0]?.found === true;
}

/** Skips send_expired the campaign's queued recipients older than CAMPAIGN_QUEUED_MAX_MS that still
 * have no message (their send job is gone). Only campaign_recipients rows are locked; a send job
 * that creates the message first wins (the guard is re-evaluated on the locked row). */
export async function expireStaleRecipients(tx: Tx, campaignId: string): Promise<number> {
  const result = await tx.execute(sql`UPDATE campaign_recipients SET ${skipSet('send_expired')}
    WHERE campaign_id = ${campaignId}::uuid AND status = 'queued' AND message_id IS NULL
      AND NOT (${QUEUED_FRESH})`);
  return result.rowCount ?? 0;
}

/** S6-10a: skips send_expired (message_id kept) the campaign's queued recipients older than
 * CAMPAIGN_QUEUED_MAX_MS whose message has no final send_status yet (its message.send job is gone,
 * e.g. Redis lost): the feed job then always ends (decision 43). Run after syncSettledRecipients,
 * so a final message settles sent/failed instead. Only queued rows change, so a late result no
 * longer overwrites it (settleCampaignRecipient touches queued rows only). */
export async function expireUnsettledRecipients(tx: Tx, campaignId: string): Promise<number> {
  const result = await tx.execute(sql`UPDATE campaign_recipients r SET status = 'skipped',
      reason_code = 'send_expired', decided_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE r.campaign_id = ${campaignId}::uuid AND r.status = 'queued' AND r.message_id IS NOT NULL
      AND NOT (${QUEUED_FRESH})
      AND NOT EXISTS (SELECT 1 FROM messages m
        WHERE m.id = r.message_id AND m.sent_at = r.message_sent_at
          AND m.send_status IN ('sent', 'failed', 'unknown'))`);
  return result.rowCount ?? 0;
}

export type PhoneToLookUp = { account: string; customer: string; phone: string };
export type FeedResult =
  | 'queued'
  | 'skipped'
  | 'gone'
  | 'full'
  | 'stopped'
  | { defer: number }
  /** The account's lookup turn is taken: ask Zalo now, outside the transaction. */
  | { lookup: PhoneToLookUp }
  /** The account asked less than lookupWaitMs ago. */
  | { lookupIn: number };

type Recipient = {
  tenant: string;
  account: string;
  customer: string;
  conversation: string | null;
};

export const msOf = (rows: { t: number }[]) => rows.map((r) => Number(r.t));

export async function skipPendingRecipient(
  tx: Tx,
  recipientId: string,
  reason: string,
): Promise<FeedResult> {
  const { rowCount } = await tx.execute(sql`UPDATE campaign_recipients SET ${skipSet(reason)}
    WHERE id = ${recipientId}::uuid AND status = 'pending'`);
  return (rowCount ?? 0) > 0 ? 'skipped' : 'gone';
}

/** The caller holds the account's feed lock, so two campaigns never take the same turn. */
async function takeLookupTurn(
  tx: Tx,
  recipientId: string,
  target: PhoneToLookUp,
): Promise<FeedResult> {
  const wait = await lookupWaitMs(tx, target.account);
  if (wait > 0) return { lookupIn: wait };
  await tx.execute(sql`UPDATE campaign_recipients SET lookup_at = clock_timestamp(),
      updated_at = clock_timestamp() WHERE id = ${recipientId}::uuid AND status = 'pending'`);
  const { account, customer, phone } = target;
  return { lookup: { account, customer, phone } };
}

/** Decides one pending recipient of a running campaign (erd.md decision 42). */
export async function feedOne(
  tx: Tx,
  input: { campaignId: string; recipientId: string; rules: CampaignRules; now: number },
): Promise<FeedResult> {
  const { campaignId, recipientId, rules, now } = input;
  const found = await tx.execute<Recipient>(sql`SELECT current_setting('app.tenant_id') AS tenant,
      channel_account_id::text AS account, customer_id::text AS customer,
      conversation_id::text AS conversation
    FROM campaign_recipients
    WHERE id = ${recipientId}::uuid AND campaign_id = ${campaignId}::uuid AND status = 'pending'`);
  const r = found.rows[0];
  if (r === undefined) return 'gone';
  await lockAccountFeed(tx, r.account);

  const campaign = await tx.execute<
    { status: string; creator: string | null } & CampaignAudienceOptions
  >(
    sql`SELECT status, created_by::text AS creator, message_first AS "messageFirst",
        include_open_conversations AS "includeOpenConversations",
        include_recent_contacts AS "includeRecentContacts", lookup_unknown AS "lookupUnknown"
      FROM campaigns WHERE id = ${campaignId}::uuid FOR SHARE`,
  );
  const options = campaign.rows[0];
  if (options?.status !== 'running') return 'stopped';

  const account = await tx.execute<{ lifecycle: string }>(
    sql`SELECT lifecycle FROM channel_accounts WHERE id = ${r.account}::uuid`,
  );
  if (account.rows[0]?.lifecycle !== 'active')
    return skipPendingRecipient(tx, recipientId, 'channel_removed');

  // Lock first, then read: a merge committed while this waited is seen (READ COMMITTED re-reads
  // the locked row), so a merged profile is never queued.
  const kept = await tx.execute<{
    kept: string;
  }>(sql`SELECT coalesce(merged_into_id, id)::text AS kept
    FROM customers WHERE id = ${r.customer}::uuid FOR NO KEY UPDATE`);
  if (kept.rows[0]?.kept !== r.customer) return skipPendingRecipient(tx, recipientId, 'merged');
  if (await lineageAlreadyReached(tx, campaignId, r.customer))
    return skipPendingRecipient(tx, recipientId, 'merged');

  const [facts] = await contactFacts(tx, [r.customer], r.account);
  // Read again at their turn: the creator may have lost the customer, or the permission, since.
  if (
    facts?.hasThread !== true &&
    options.messageFirst &&
    !(await openableBy(tx, options.creator, [r.customer])).has(r.customer)
  )
    return skipPendingRecipient(tx, recipientId, 'no_thread');
  const known = await tx.execute<{ uid: boolean; phone: string | null }>(sql`SELECT
      ${knownUidSql(sql`${r.customer}::uuid`, r.account)} AS uid,
      (SELECT value FROM customer_identities WHERE customer_id = ${r.customer}::uuid
        AND kind = 'phone' ORDER BY created_at, id LIMIT 1) AS phone`);
  const canOpen =
    facts?.hasThread === true || (options.messageFirst && known.rows[0]?.uid === true);
  // Every check below also holds before a lookup, except the queue and quota of messages.
  const phone = !canOpen && options.lookupUnknown ? (known.rows[0]?.phone ?? null) : null;

  const waiting = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n
    FROM campaign_recipients WHERE channel_account_id = ${r.account}::uuid
      AND status = 'queued' AND message_id IS NULL AND ${QUEUED_FRESH}`);
  if (phone === null && (waiting.rows[0]?.n ?? 0) >= MAX_WAITING_PER_ACCOUNT) return 'full';

  const lastContact = facts?.lastContactAt ?? null;
  const optedOut = await isCustomerOptedOut(tx, r.customer);
  const week = await weeklySendsMs(tx, r.customer);
  const friend = await isCustomerFriend(tx, r.customer, r.account, r.conversation);

  const accountDisabled = await isCustomerAccountDisabled(
    tx,
    r.customer,
    r.account,
    r.conversation,
  );

  const decision = decideRecipient({
    now,
    rules,
    accountDisabled,
    merged: false,
    hasThread: canOpen || phone !== null,
    options,
    optedOut,
    conversationStatuses: facts?.statuses ?? [],
    lastContactAt: lastContact === null ? null : Number(lastContact),
    queuedAtTimes: week,
    quota: {
      friend,
      recentSendsMs: phone === null ? await recentSendsMs(tx, r.account, friend) : [],
    },
  });
  if (decision.action === 'skip') return skipPendingRecipient(tx, recipientId, decision.reason);
  if (decision.action === 'defer') return { defer: decision.until };
  if (phone !== null) return takeLookupTurn(tx, recipientId, { ...r, phone });

  // Only now, when a message is about to go out, does a customer without a thread get one.
  const conversation = r.conversation ?? (await ensureCampaignThread(tx, r.customer, r.account));
  if (conversation === null) return skipPendingRecipient(tx, recipientId, 'no_thread');
  const queued = await tx.execute<{ at: string }>(sql`UPDATE campaign_recipients
    SET status = 'queued', conversation_id = ${conversation}::uuid, queued_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE id = ${recipientId}::uuid AND status = 'pending'
    RETURNING to_char(queued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`);
  const at = queued.rows[0]?.at;
  if (at === undefined) return 'gone';
  const ref = await verifyAccount(tx, r.account, accountBelongsToTenant);
  await enqueue(
    tx,
    { tenantId: r.tenant, type: 'campaign.send', version: 1, data: { recipientId } },
    ref,
    { jobId: uuidv5(`${recipientId}/send/${at}`, uuidv5.URL) },
  );
  return 'queued';
}
