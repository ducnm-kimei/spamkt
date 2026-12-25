// S34-01a, S34-02b; US-CUS-21, US-CUS-22; permissions.md §7.1 items 2b-2e; ADR 0003 M3, M4; CLAUDE.md
// invariants 1, 2, 5, 6, 8. Staff open a customer's 1-1 Zalo conversation from the profile. Every function runs
// inside the caller's withTenant (RLS underneath).
// - A caller may open exactly where they could send (sendScopeWhere), plus an empty thread on an
//   account they work at. Opening sends nothing: the first message goes through the send queue.
// - Lock order as ingest: customer, then conversation. Never a lock on channel_accounts (#456).
// - A Zalo uid belongs to one account (never matched across accounts) and never leaves this file.
import {
  CUSTOMER_OUTREACH_ERROR_CODES,
  CUSTOMER_ZALO_ACCOUNTS_MAX,
  type CustomerZaloAccount,
  type EffectivePermissions,
  maskPhonesInText,
  needsReconnect,
  scopeOf,
} from '@spamkt/shared';
import { and, eq, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { channelAccounts, conversations, customers } from '../../../db/schema/index.js';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { AuditWriter } from '../../audit/audit-writer.js';
import { contactBlockedSql, conversationNotBlockedSql } from '../../channel/blocked-contacts.js';
import {
  accountBranchIdsSql,
  accountInBranches,
  staffAtAccountBranches,
} from '../../channel/channel-health.repository.js';
import {
  type CustomerAccess,
  customerAccessOf,
  customerScopeWhere,
  notMerged,
} from '../../customer/customer-scope.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import {
  foundInScope,
  scopedNotFound,
  scopePredicate,
  verifiedScope,
} from '../../rbac/scope-sql.js';
import { autoAssignFirstReply, lockCustomer } from '../assignees/assignee-writes.js';
import { CONVERSATION_UPDATED_EVENT, writeChatEvent } from '../chat-events.js';
import {
  conversationAccessOf,
  findConversationInScope,
  queueCovers,
  queueReachOf,
  type SendAccess,
} from '../conversation-scope.js';
import {
  lockConversationState,
  openOutboundUserConversation,
} from '../inbound/thread.repository.js';
import { assertCanSend } from '../send/outbound.repository.js';

export interface OutreachCaller {
  readonly userId: string;
  readonly effective: EffectivePermissions;
}

export type AccountRow = {
  accountId: string;
  displayName: string | null;
  lifecycle: string;
  sessionState: string;
  statusReason: string | null;
  conversationId: string | null;
  uid: string | null;
  branchIds: string[];
  inQueue: boolean;
};

const isUuid = (value: string) => z.uuid().safeParse(value).success;

/** customer.view and chat.send, both required (403). */
export function accessOf(caller: OutreachCaller): {
  customer: CustomerAccess;
  send: SendAccess;
} {
  const { effective } = caller;
  const userId = caller.userId.toLowerCase();
  const send = scopeOf(effective, 'chat.send');
  if (send === undefined) throw new AppException(403, PERMISSION_DENIED);
  return {
    customer: customerAccessOf(effective, userId),
    send: { userId, send: verifiedScope(send), queueReach: queueReachOf(effective) },
  };
}

/** The unmerged customer `id` within customer.view (lowercase id), or the scoped 404. */
export async function requireCustomer(tx: Tx, access: CustomerAccess, id: string): Promise<string> {
  if (!isUuid(id)) throw scopedNotFound();
  const customerId = id.toLowerCase();
  foundInScope(
    await tx
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.id, customerId), notMerged, customerScopeWhere(access)))
      .limit(1),
  );
  return customerId;
}

/** The personal Zalo accounts the caller may message `customerId` from, or only `accountId` (then
 * a removed one too: the caller answers 409). The scope is sendScopeWhere's, per account: with no
 * thread yet, an assignee must work at one of the account's branches. A null `customerId` is a
 * customer still to be created, whose creator will be the assignee. With `uid`, the thread and the
 * identity are that Zalo person's only: a customer may hold several uids on one account. */
export async function accountRows(
  tx: Tx,
  access: SendAccess,
  customerId: string | null,
  accountId?: string,
  uid?: string,
): Promise<AccountRow[]> {
  const { userId, send, queueReach } = access;
  const branchIn = (ids: readonly string[]) => accountInBranches(channelAccounts.id, ids);
  const worksAtAccount = (user: string): SQL =>
    staffAtAccountBranches(sql`${user}::uuid`, channelAccounts.id);
  const assignedTo = (user: string): SQL =>
    customerId === null
      ? worksAtAccount(user)
      : sql`EXISTS (SELECT 1 FROM customer_assignees a
      WHERE a.tenant_id = ${channelAccounts.tenantId} AND a.customer_id = ${customerId}::uuid
        AND a.user_id = ${user}::uuid)
    AND (thread.id IS NOT NULL OR ${worksAtAccount(user)})`;
  const sendPart = scopePredicate({ branchIn, assignedTo }, { userId, scope: send });
  const queuePart = scopePredicate({ branchIn }, { userId, scope: queueReach });
  // The queue is per customer: no `sale` yet (unassignedUserThread).
  const noSale = sql`NOT EXISTS (SELECT 1 FROM customer_assignees a
    WHERE a.tenant_id = ${channelAccounts.tenantId} AND a.customer_id = ${customerId}::uuid
      AND a.kind = 'sale')`;
  const filter =
    accountId === undefined
      ? sql`${channelAccounts.lifecycle} = 'active'`
      : sql`${channelAccounts.id} = ${accountId}::uuid`;
  const threadOfUid = uid === undefined ? sql`` : sql`AND ${conversations.threadId} = ${uid}`;
  const identOfUid = uid === undefined ? sql`` : sql`AND i.value = ${uid}`;
  const { rows } = await tx.execute<AccountRow>(sql`SELECT
      channel_accounts.id::text AS "accountId", channel_accounts.display_name AS "displayName",
      channel_accounts.lifecycle, channel_accounts.session_state AS "sessionState",
      channel_accounts.status_reason AS "statusReason", thread.id::text AS "conversationId",
      ident.value AS "uid", ${accountBranchIdsSql(channelAccounts.id)} AS "branchIds",
      ${noSale} AS "inQueue"
    FROM channel_accounts
    LEFT JOIN LATERAL (SELECT conversations.id FROM conversations
      WHERE ${conversations.tenantId} = ${channelAccounts.tenantId}
        AND ${conversations.channelAccountId} = ${channelAccounts.id}
        AND ${conversations.threadType} = 'user'
        AND ${conversations.customerId} = ${customerId}::uuid ${threadOfUid}
        AND ${conversationNotBlockedSql()}
      ORDER BY conversations.last_message_at DESC, conversations.id LIMIT 1) thread ON true
    LEFT JOIN LATERAL (SELECT i.value FROM customer_identities i
      WHERE i.tenant_id = ${channelAccounts.tenantId}
        AND i.channel_account_id = ${channelAccounts.id}
        AND i.kind = 'zalo_uid' AND i.customer_id = ${customerId}::uuid ${identOfUid}
        AND NOT EXISTS (SELECT 1 FROM channel_contacts bc WHERE bc.tenant_id = i.tenant_id
          AND bc.channel_account_id = i.channel_account_id AND bc.kind = 'user'
          AND bc.external_id = i.value AND ${contactBlockedSql('bc')})
      ORDER BY i.id LIMIT 1) ident ON true
    WHERE channel_accounts.kind = 'zalo_personal' AND ${filter}
      AND (${sendPart} OR (${queuePart} AND ${noSale}))
    ORDER BY channel_accounts.display_name NULLS LAST, channel_accounts.id
    LIMIT ${CUSTOMER_ZALO_ACCOUNTS_MAX}`);
  return rows;
}

const reachOf = (row: AccountRow): CustomerZaloAccount['reach'] => {
  if (row.conversationId !== null) return 'conversation';
  return row.uid !== null ? 'known' : 'unknown';
};

/** The active accounts the caller may message the customer from, by name. */
export async function listCustomerZaloAccounts(
  tx: Tx,
  caller: OutreachCaller,
  customerId: string,
): Promise<CustomerZaloAccount[]> {
  const access = accessOf(caller);
  const id = await requireCustomer(tx, access.customer, customerId);
  return (await accountRows(tx, access.send, id)).map((row) => ({
    channelAccountId: row.accountId,
    displayName: row.displayName === null ? null : maskPhonesInText(row.displayName),
    reach: reachOf(row),
    conversationId: row.conversationId,
    needsReconnect: needsReconnect(row.sessionState, row.statusReason),
  }));
}

/** One account the caller may open the customer's thread on; the customer is locked, and both scopes
 * (customer.view again, then the account) are read after the lock: the loser of a race for the queue
 * sees the winner, and someone just unassigned cannot take the customer back from the queue. A new
 * thread needs an account that can send; an existing one opens while the account needs a reconnect. */
export async function loadOutreachTarget(
  tx: Tx,
  caller: OutreachCaller,
  customerId: string,
  accountId: string,
  uid?: string,
): Promise<{ row: AccountRow; send: SendAccess }> {
  const access = accessOf(caller);
  const id = await requireCustomer(tx, access.customer, customerId);
  if (!isUuid(accountId)) throw scopedNotFound();
  if (!(await lockCustomer(tx, id))) throw scopedNotFound();
  await requireCustomer(tx, access.customer, id);
  const row = foundInScope(await accountRows(tx, access.send, id, accountId.toLowerCase(), uid));
  if (row.lifecycle === 'removed' || row.conversationId === null) assertCanSend(row);
  return { row, send: access.send };
}

/** The empty 1-1 thread of the customer's known uid on the account, announced to the inbox. */
async function createThread(tx: Tx, row: AccountRow, customerId: string): Promise<string> {
  const { accountId, uid } = row;
  if (uid === null)
    throw new AppException(409, CUSTOMER_OUTREACH_ERROR_CODES.ZALO_IDENTITY_UNKNOWN);
  const conversationId = await openOutboundUserConversation(tx, { accountId, uid, customerId });
  if (conversationId === null) throw scopedNotFound();
  const state = await lockConversationState(tx, conversationId);
  await writeChatEvent(tx, CONVERSATION_UPDATED_EVENT, {
    conversationId,
    status: state.status,
    lastMessageAt: new Date(state.lastMessageAt).toISOString(),
  });
  return conversationId;
}

/** Opens the customer's 1-1 thread on the account (existing, or empty for a known uid) and returns
 * its id; with `uid`, the thread of exactly that Zalo person. The opener becomes the `sale` when
 * there is none, as the first replier does (§7.1 2b). */
export async function openCustomerConversation(
  tx: Tx,
  audit: AuditWriter,
  caller: OutreachCaller,
  customerId: string,
  accountId: string,
  uid?: string,
): Promise<string> {
  const { row, send } = await loadOutreachTarget(tx, caller, customerId, accountId, uid);
  const customer = customerId.toLowerCase();
  const { userId } = send;
  const conversationId = row.conversationId ?? (await createThread(tx, row, customer));
  if (row.inQueue && queueCovers(send.queueReach, row.branchIds))
    await autoAssignFirstReply(tx, audit, { customerId: customer, userId, conversationId });
  // The final check: the opener must see what they opened, else everything rolls back (404).
  await findConversationInScope(tx, conversationAccessOf(caller.effective, userId), conversationId);
  return conversationId;
}
