// CLAUDE.md invariants 1, 5, 6; decisions/2026-12-25-campaign-audience-options.md. A broadcast with
// messageFirst reaches a customer without a thread through the Zalo uid already known on the very
// sending account: no uid of another account, no new customer. With lookupUnknown a customer known only
// by phone is reachable too: the feed looks the phone up first (campaign-lookup.repository.ts).
import type { CampaignAudienceOptions } from '@spamkt/shared';
import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { isBlockedThread } from '../channel/blocked-contacts.js';
import { openOutboundUserConversation } from '../chat/inbound/thread.repository.js';
import { creatorAudienceWhere } from './campaign-scope.js';

export const knownUidSql = (customerId: SQLWrapper, accountId: string | SQLWrapper) =>
  sql`EXISTS (SELECT 1 FROM customer_identities ci
    WHERE ci.tenant_id = current_setting('app.tenant_id')::uuid AND ci.customer_id = ${customerId}
      AND ci.kind = 'zalo_uid' AND ci.channel_account_id = ${accountId}::uuid)`;

export const hasPhoneSql = (customerId: SQLWrapper) =>
  sql`EXISTS (SELECT 1 FROM customer_identities cp
    WHERE cp.tenant_id = current_setting('app.tenant_id')::uuid AND cp.customer_id = ${customerId}
      AND cp.kind = 'phone')`;

/** No thread on the account, but the options give a way to one. */
export const reachableSql = (
  customerId: SQLWrapper,
  accountId: string,
  o: CampaignAudienceOptions,
): SQL =>
  !o.messageFirst
    ? sql`false`
    : o.lookupUnknown
      ? sql`(${knownUidSql(customerId, accountId)} OR ${hasPhoneSql(customerId)})`
      : knownUidSql(customerId, accountId);

/** The customers of `ids` reachable through the options (reachableSql). */
export async function reachableAmong(
  tx: Tx,
  ids: readonly string[],
  accountId: string,
  options: CampaignAudienceOptions,
): Promise<Set<string>> {
  if (ids.length === 0 || !options.messageFirst) return new Set();
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT i.id::text AS id
    FROM unnest(${sql.param([...ids])}::uuid[]) AS i(id) WHERE ${reachableSql(sql`i.id`, accountId, options)}`);
  return new Set(rows.map((r) => r.id));
}

/** The customers of `ids` whom the campaign's creator may see now (`customer.view`). A thread brings
 * its customer into the branches of the account, so a campaign opens one, or looks a phone up, only
 * for these: else a branch creator would gain the customers of other branches (invariants 2, 3). */
export async function openableBy(
  tx: Tx,
  createdBy: string | null,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const audience = await creatorAudienceWhere(tx, createdBy);
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM customers
    WHERE id = ANY(${sql.param([...ids])}::uuid[]) AND ${audience}`);
  return new Set(rows.map((r) => r.id));
}

/** The customer's 1-1 thread on the account: the latest one, else opened (empty) for the known uid;
 * null when there is none or the contact is blocked. The caller holds the customer lock. */
export async function ensureCampaignThread(
  tx: Tx,
  customerId: string,
  accountId: string,
): Promise<string | null> {
  const existing = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM conversations
    WHERE customer_id = ${customerId}::uuid AND channel_account_id = ${accountId}::uuid
      AND thread_type = 'user' ORDER BY last_inbound_at DESC NULLS LAST, id LIMIT 1`);
  if (existing.rows[0] !== undefined) return existing.rows[0].id;
  const { rows } = await tx.execute<{ uid: string }>(sql`SELECT value AS uid
    FROM customer_identities WHERE customer_id = ${customerId}::uuid AND kind = 'zalo_uid'
      AND channel_account_id = ${accountId}::uuid ORDER BY created_at DESC, id LIMIT 1`);
  const uid = rows[0]?.uid;
  if (uid === undefined || (await isBlockedThread(tx, accountId, uid))) return null;
  return openOutboundUserConversation(tx, { accountId, uid, customerId });
}
