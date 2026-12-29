// Platform-wide block of Zalo system accounts and pages (packages/shared blocked-contacts.ts). Keyed
// on the globalId (the uid differs per Zalo account). Used by the friend-list sweep, ingest, every
// list and outbound write and the campaign audience, so no single missed filter lets a message reach
// such a contact. A thread is blocked by its own uid, or by a customer that is nothing but the page.
import { PLATFORM_BLOCKED_GLOBAL_IDS } from '@spamkt/shared';
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { conversations } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';

const list = () => sql`${sql.param([...PLATFORM_BLOCKED_GLOBAL_IDS])}::text[]`;

/** The contact row `alias` (a channel_contacts alias) carries a blocked globalId. Never null: most
 * people who are not friends have no globalId yet. */
export const contactBlockedSql = (alias: string) =>
  sql`((${sql.raw(alias)}.global_id = ANY(${list()})) IS TRUE)`;

/**
 * The customers that are only a blocked account or page: they carry such a globalId, the system made
 * them, and nothing says that a person is behind them. Someone whose profile was merged with a page
 * keeps their profile, their threads and every message (invariant 4).
 *
 * `provisional` is read by a scalar subquery on purpose. It is not flattened into a join, so the
 * query can only start from the few blocked ids; with a join the planner could start from every
 * customer of a tenant that had no statistics yet.
 */
const blockedCustomerIds = (
  join: SQL,
  provisional: SQL,
) => sql`SELECT bg.customer_id FROM customer_global_ids bg ${join}
  WHERE bg.tenant_id = current_setting('app.tenant_id')::uuid AND bg.global_id = ANY(${list()})
    AND ${provisional}
    AND NOT EXISTS (SELECT 1 FROM customer_global_ids o WHERE o.tenant_id = bg.tenant_id
      AND o.customer_id = bg.customer_id AND o.global_id <> ALL(${list()}))
    AND NOT EXISTS (SELECT 1 FROM customer_identities p WHERE p.tenant_id = bg.tenant_id
      AND p.customer_id = bg.customer_id AND p.kind = 'phone')
    AND NOT EXISTS (SELECT 1 FROM customer_merges m WHERE m.tenant_id = bg.tenant_id
      AND m.kept_customer_id = bg.customer_id AND m.actor_kind = 'user')`;
/** For per-row checks: the set can only start from the few blocked ids. */
const blockedCustomers = () =>
  blockedCustomerIds(
    sql.empty(),
    sql`(SELECT bk.provisional FROM customers bk
      WHERE bk.tenant_id = bg.tenant_id AND bk.id = bg.customer_id)`,
  );
/** For the report only: it reads the set once per statement with nested loops disabled
 * (report/response-times.repository.ts) and its plan allows no SubPlan, so it joins. */
const reportBlockedCustomers = () =>
  blockedCustomerIds(
    sql`JOIN customers bk ON bk.tenant_id = bg.tenant_id AND bk.id = bg.customer_id`,
    sql`bk.provisional`,
  );
/** The set is computed once (a hashed SubPlan), so a list pays one probe per row. A null id (a
 * group) is not blocked. */
export const customerBlockedSql = (customerId: SQLWrapper) =>
  sql`(((${customerId}) IN (${blockedCustomers()})) IS TRUE)`;
export const customerNotBlockedSql = (customerId: SQLWrapper) =>
  sql`(NOT ${customerBlockedSql(customerId)})`;

/** For queries on `conversations` (unaliased): not a 1-1 thread with a blocked account or page. */
export const conversationNotBlockedSql = (): SQL => sql`(${conversations.threadType} <> 'user' OR (
  ${customerNotBlockedSql(conversations.customerId)}
  AND NOT EXISTS (SELECT 1 FROM channel_contacts bc WHERE bc.tenant_id = ${conversations.tenantId}
    AND bc.channel_account_id = ${conversations.channelAccountId} AND bc.kind = 'user'
    AND bc.external_id = ${conversations.threadId} AND ${contactBlockedSql('bc')})))`;

/** The same rule for a report over many conversations: every blocked thread is found once, before
 * the rows are read (an InitPlan), with nothing to evaluate per row but the comparison. */
export const conversationNotInBlockedSetSql = (): SQL => sql`${conversations.id} <> ALL (ARRAY(
  SELECT bv.id FROM conversations bv
    JOIN channel_contacts bc ON bc.tenant_id = bv.tenant_id
      AND bc.channel_account_id = bv.channel_account_id AND bc.external_id = bv.thread_id
    WHERE bv.tenant_id = current_setting('app.tenant_id')::uuid AND bv.thread_type = 'user'
      AND bc.kind = 'user' AND bc.global_id = ANY(${list()})
  UNION
  SELECT bv.id FROM conversations bv JOIN (${reportBlockedCustomers()}) bs ON bs.customer_id = bv.customer_id
    WHERE bv.tenant_id = current_setting('app.tenant_id')::uuid AND bv.thread_type = 'user'))`;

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
  const { rows } = await tx.execute(sql`SELECT 1 FROM conversations
    WHERE id = ${conversationId}::uuid AND NOT ${conversationNotBlockedSql()}`);
  return rows.length > 0;
}
