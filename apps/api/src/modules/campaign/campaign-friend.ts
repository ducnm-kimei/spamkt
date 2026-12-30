// Owner 30/12/2026; CLAUDE.md invariants 1, 5, 6. Who counts as a Zalo friend of the sending account
// for the pace of campaign sends: the account's synced contact says so. Anything else (not a friend,
// unknown, gone from the list, a contact of another account) is a stranger and gets the slow pace.
import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

const friendContactSql = (accountId: SQLWrapper, uidIs: SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM channel_contacts cc
    WHERE cc.tenant_id = current_setting('app.tenant_id')::uuid
      AND cc.channel_account_id = ${accountId} AND cc.kind = 'user' AND cc.is_friend
      AND cc.gone_at IS NULL AND cc.external_id ${uidIs})`;

/** The 1-1 thread `threadId` of the account is with a friend. */
export const threadIsFriendSql = (threadId: SQLWrapper, accountId: SQLWrapper): SQL =>
  friendContactSql(accountId, sql`= ${threadId}`);

/** The uid a campaign message to the customer goes to on the account is a friend: that of the
 * recipient's `conversationId` when it has one, else the thread ensureCampaignThread picks (keep the
 * two orders in sync). Another uid of the customer says nothing about this send. The friends are one
 * uncorrelated set (hashed once): a lookup per recipient reads the whole contact list each time. */
export const customerIsFriendSql = (
  customerId: SQLWrapper,
  accountId: SQLWrapper,
  conversationId: SQLWrapper = sql`NULL::uuid`,
): SQL =>
  sql`((${accountId}, coalesce(
      (SELECT fc.thread_id FROM conversations fc
        WHERE fc.tenant_id = current_setting('app.tenant_id')::uuid AND fc.id = ${conversationId}),
      (SELECT ft.thread_id FROM conversations ft
        WHERE ft.tenant_id = current_setting('app.tenant_id')::uuid
          AND ft.customer_id = ${customerId} AND ft.channel_account_id = ${accountId}
          AND ft.thread_type = 'user' ORDER BY ft.last_inbound_at DESC NULLS LAST, ft.id LIMIT 1),
      (SELECT fi.value FROM customer_identities fi
        WHERE fi.tenant_id = current_setting('app.tenant_id')::uuid
          AND fi.customer_id = ${customerId} AND fi.channel_account_id = ${accountId}
          AND fi.kind = 'zalo_uid' ORDER BY fi.created_at DESC, fi.id LIMIT 1), ''))
    IN (SELECT cc.channel_account_id, cc.external_id FROM channel_contacts cc
      WHERE cc.tenant_id = current_setting('app.tenant_id')::uuid AND cc.kind = 'user'
        AND cc.is_friend AND cc.gone_at IS NULL))`;

export async function isCustomerFriend(
  tx: Tx,
  customerId: string,
  accountId: string,
  conversationId: string | null = null,
) {
  const { rows } = await tx.execute<{ friend: boolean }>(
    sql`SELECT ${customerIsFriendSql(
      sql`${customerId}::uuid`,
      sql`${accountId}::uuid`,
      sql`${conversationId}::uuid`,
    )} AS friend`,
  );
  return rows[0]?.friend === true;
}

export async function isFriendConversation(tx: Tx, conversationId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ friend: boolean }>(sql`SELECT
      ${threadIsFriendSql(sql`cv.thread_id`, sql`cv.channel_account_id`)} AS friend
    FROM conversations cv WHERE cv.id = ${conversationId}::uuid`);
  return rows[0]?.friend === true;
}
