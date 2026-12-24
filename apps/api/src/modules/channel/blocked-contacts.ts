// Platform-wide block of Zalo system accounts (packages/shared blocked-contacts.ts). Keyed on the
// globalId (the uid differs per Zalo account). Used by the friend-list sweep, ingest, every outbound
// write and the campaign audience, so no single missed filter lets a message reach such a contact.
import { PLATFORM_BLOCKED_GLOBAL_IDS } from '@spamkt/shared';
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

const list = () => sql`${sql.param([...PLATFORM_BLOCKED_GLOBAL_IDS])}::text[]`;

/** SQL predicate: the contact row `alias` (a channel_contacts alias) carries a blocked globalId. */
export const contactBlockedSql = (alias: string) =>
  sql`${sql.raw(alias)}.global_id = ANY(${list()})`;

/** SQL predicate: the customer id expression is linked to a blocked globalId (profile or friend list). */
export const customerBlockedSql = (customerId: SQL) => sql`(
  EXISTS (SELECT 1 FROM customer_global_ids bg WHERE bg.customer_id = ${customerId}
    AND bg.global_id = ANY(${list()}))
  OR EXISTS (SELECT 1 FROM channel_contacts bc WHERE bc.customer_id = ${customerId}
    AND bc.global_id = ANY(${list()})))`;

/**
 * SQL predicate for lists: `customerId` is not blocked. The set is computed once (a hashed SubPlan;
 * IS TRUE keeps the planner from turning it into a join), so a list pays one probe per row. A null
 * id (a group) is never blocked.
 */
export const customerNotBlockedSql = (customerId: SQLWrapper) => sql`((${customerId}) IN (
  SELECT bg.customer_id FROM customer_global_ids bg
    WHERE bg.tenant_id = current_setting('app.tenant_id')::uuid AND bg.global_id = ANY(${list()})
  UNION ALL SELECT bc.customer_id FROM channel_contacts bc
    WHERE bc.tenant_id = current_setting('app.tenant_id')::uuid AND bc.customer_id IS NOT NULL
      AND bc.global_id = ANY(${list()}))) IS NOT TRUE`;

/** The 1-1 thread `uid` of `accountId` belongs to a blocked contact (friend row or its customer). */
export async function isBlockedThread(tx: Tx, accountId: string, uid: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`
    SELECT 1 FROM channel_contacts c
    WHERE c.channel_account_id = ${accountId}::uuid AND c.kind = 'user' AND c.external_id = ${uid}
      AND ${contactBlockedSql('c')}
    UNION ALL
    SELECT 1 FROM customer_identities i
    WHERE i.kind = 'zalo_uid' AND i.channel_account_id = ${accountId}::uuid AND i.value = ${uid}
      AND ${customerBlockedSql(sql`i.customer_id`)}
    LIMIT 1`);
  return rows.length > 0;
}

export async function isBlockedCustomer(tx: Tx, customerId: string): Promise<boolean> {
  const { rows } = await tx.execute(
    sql`SELECT 1 WHERE ${customerBlockedSql(sql`${customerId}::uuid`)}`,
  );
  return rows.length > 0;
}

/** The conversation is a 1-1 thread with a blocked contact (by its uid or by its customer). */
export async function isBlockedConversation(tx: Tx, conversationId: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`
    SELECT 1 FROM conversations v
    WHERE v.id = ${conversationId}::uuid AND v.thread_type = 'user' AND (
      EXISTS (SELECT 1 FROM channel_contacts c WHERE c.channel_account_id = v.channel_account_id
        AND c.kind = 'user' AND c.external_id = v.thread_id AND ${contactBlockedSql('c')})
      OR (v.customer_id IS NOT NULL AND ${customerBlockedSql(sql`v.customer_id`)}))`);
  return rows.length > 0;
}
