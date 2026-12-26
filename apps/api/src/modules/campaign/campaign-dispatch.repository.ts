// S6-09a; CLAUDE.md invariants 1, 6; erd.md decision 42. Reads and writes of the campaign.dispatch
// job inside the caller's withTenant: the row, the plan/tenant gate and the recipient snapshot.
// S6-10c (Q-53 (a), Q-19 (a)): tenantSuspended / accountDown, the durable stop checks of each feed
// tick (channel_accounts read without a row lock, zalo-channel gotcha #456).
import {
  CAMPAIGN_AUDIENCE_DEFAULTS,
  CAMPAIGN_LIMITS,
  parseSegmentFilter,
  planHasCampaign,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { CAMPAIGN_PROJECTION, type CampaignRow, campaignRowOf } from './campaign.repository.js';
import { knownUidSql, openableBy, reachableSql } from './campaign-thread.repository.js';
import { matchingCustomerIds } from './segment-preview.repository.js';

const BATCH = 500;

export const loadForDispatch = (tx: Tx, id: string): Promise<CampaignRow | undefined> =>
  campaignRowOf(tx, sql`SELECT ${CAMPAIGN_PROJECTION} FROM campaigns WHERE id = ${id}::uuid`);

/** True when the tenant is active and its plan includes campaign (never throws). */
export async function campaignGate(tx: Tx): Promise<boolean> {
  const tenant = await tx.execute<{ status: string }>(
    sql`SELECT status FROM tenants WHERE id = current_setting('app.tenant_id')::uuid`,
  );
  if (tenant.rows[0]?.status !== 'active') return false;
  const { rows } = await tx.execute<{ features: string[] }>(sql`SELECT p.features
    FROM subscriptions s JOIN plans p ON p.id = s.plan_id
    WHERE s.tenant_id = current_setting('app.tenant_id')::uuid`);
  return rows[0] !== undefined && planHasCampaign(rows[0].features);
}

/** Session states that stop the campaigns of an account (channel_down). */
export const CHANNEL_DOWN_STATES = ['qr_required', 'taken_over', 'blocked'] as const;

/** True when the caller's tenant is suspended. */
export async function tenantSuspended(tx: Tx): Promise<boolean> {
  const { rows } = await tx.execute<{ status: string }>(
    sql`SELECT status FROM tenants WHERE id = current_setting('app.tenant_id')::uuid`,
  );
  return rows[0]?.status === 'suspended';
}

/** True when the account is missing (another tenant's, under RLS), not active, or its session is in
 * CHANNEL_DOWN_STATES. No row lock. */
export async function accountDown(tx: Tx, accountId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ lifecycle: string; session_state: string }>(sql`SELECT
      lifecycle, session_state FROM channel_accounts WHERE id = ${accountId}::uuid`);
  const row = rows[0];
  return (
    row === undefined ||
    row.lifecycle !== 'active' ||
    (CHANNEL_DOWN_STATES as readonly string[]).includes(row.session_state)
  );
}

/**
 * Recipients of `row.filterSnapshot` (non-merged customers, threaded first then by id, at most
 * recipientsPerCampaign): with a user thread on the campaign's account → pending, else skipped
 * no_thread; with messageFirst a customer whose Zalo uid on the account is known (or, with
 * lookupUnknown, only their phone) is pending without a
 * conversation, when the creator may see them (openableBy; the feed opens it when their turn comes). Idempotent on (tenant_id, campaign_id, customer_id); a skipped/audience_changed row
 * that matches again with a thread goes back to pending, only while it has no message (S6-09c): a
 * row whose message exists (sent, in flight, or failed by a dropped retry) keeps that message and
 * stays skipped, because its key (decision 42, unique in message_keys) can never be queued twice
 * and a revived row would loop on a decided message. Returns the rows written.
 */
export async function snapshotRecipients(tx: Tx, row: CampaignRow): Promise<number> {
  const parsed =
    row.filterSnapshot === null
      ? parseSegmentFilter(1, {})
      : parseSegmentFilter(row.filterVersion ?? 0, row.filterSnapshot);
  // Fixed text, no data: the throw rolls the dispatch transaction back (campaign stays scheduled).
  if (!parsed.ok) throw new Error('campaign filter snapshot is not parseable');
  return addRecipients(tx, row, await matchingCustomerIds(tx, parsed.filter));
}

/** snapshotRecipients for these customers. */
export async function addRecipients(tx: Tx, row: CampaignRow, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const options =
    (row.kind === 'broadcast' ? row.audienceOptions : undefined) ?? CAMPAIGN_AUDIENCE_DEFAULTS;
  // A re-approved campaign also gets back the customers a protection it now lifts had skipped.
  const revived = [
    'audience_changed',
    ...(options.messageFirst ? ['no_thread'] : []),
    ...(options.lookupUnknown ? ['lookup_failed'] : []),
    ...(options.includeOpenConversations ? ['open_conversation'] : []),
    ...(options.includeRecentContacts ? ['recent_contact'] : []),
  ];
  const openable = options.messageFirst ? [...(await openableBy(tx, row.createdBy, ids))] : [];
  // Threaded customers first: approval caps only them at the limit, so the LIMIT may cut
  // surplus no_thread rows but never a customer who would receive the campaign.
  const { rows } = await tx.execute<{
    customer: string;
    conversation: string | null;
    reachable: boolean;
  }>(sql`
    SELECT s.id::text AS customer, s.conversation::text AS conversation,
      (s.conversation IS NOT NULL OR s.reachable) AS reachable FROM (
      SELECT c.id, (SELECT cv.id FROM conversations cv
          WHERE cv.customer_id = c.id AND cv.channel_account_id = ${row.channelAccountId}::uuid
            AND cv.thread_type = 'user'
          ORDER BY cv.last_inbound_at DESC NULLS LAST, cv.id LIMIT 1) AS conversation,
        ${knownUidSql(sql`c.id`, row.channelAccountId)} AS known,
        (c.id = ANY(${sql.param(openable)}::uuid[])
          AND ${reachableSql(sql`c.id`, row.channelAccountId, options)}) AS reachable
      FROM unnest(${sql.param(ids)}::uuid[]) AS i(id)
      JOIN customers c ON c.id = i.id AND c.merged_into_id IS NULL) AS s
    ORDER BY s.conversation IS NULL, NOT s.reachable, NOT s.known, s.id LIMIT ${CAMPAIGN_LIMITS.recipientsPerCampaign}`);
  let written = 0;
  for (let at = 0; at < rows.length; at += BATCH) {
    const batch = rows.slice(at, at + BATCH);
    const result = await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
        channel_account_id, customer_id, conversation_id, status, reason_code, decided_at)
      SELECT b.id, current_setting('app.tenant_id')::uuid, ${row.id}::uuid,
        ${row.channelAccountId}::uuid, b.customer, b.conversation,
        CASE WHEN b.reachable THEN 'pending' ELSE 'skipped' END,
        CASE WHEN NOT b.reachable THEN 'no_thread' END,
        CASE WHEN NOT b.reachable THEN clock_timestamp() END
      FROM unnest(${sql.param(batch.map(() => uuidv7()))}::uuid[],
        ${sql.param(batch.map((r) => r.customer))}::uuid[],
        ${sql.param(batch.map((r) => r.conversation))}::uuid[],
        ${sql.param(batch.map((r) => r.reachable))}::boolean[]) AS b(id, customer, conversation, reachable)
      ON CONFLICT (tenant_id, campaign_id, customer_id) WHERE enrollment_id IS NULL
      DO UPDATE SET status = 'pending',
        conversation_id = coalesce(campaign_recipients.conversation_id, EXCLUDED.conversation_id),
        reason_code = NULL, decided_at = NULL, lookup_attempts = 0, updated_at = clock_timestamp()
      WHERE campaign_recipients.status = 'skipped'
        AND campaign_recipients.reason_code = ANY(${sql.param(revived)}::text[])
        AND EXCLUDED.status = 'pending'
        AND campaign_recipients.message_id IS NULL`);
    written += result.rowCount ?? 0;
  }
  return written;
}
