// conversation-scope: S2-04; erd.md decision 11; permissions.md §1, §4, §5, §7.1, §8; CLAUDE.md invariant 2.
// S3-06a: the queue reach of a sender and the send route's predicate (queueReachOf, sendScopeWhere).
// S15-04a (ADR 0003 M4): a conversation belongs to every branch of its Zalo account's branch list
// (channel_account_branches), not to conversations.branch_id (the creating branch, M3), for the
// scope, the queue and the recipients. No cache: removing a link applies to the next query.
// Runs inside the caller's withTenant transaction, with RLS underneath.
// No endpoint or DTO here: S2-13 builds on this helper.
import { type EffectivePermissions, type Scope, scopeOf } from '@spamkt/shared';
import { and, desc, eq, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { conversations } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { conversationNotBlockedSql } from '../channel/blocked-contacts.js';
import { accountInBranches } from '../channel/channel-health.repository.js';
import {
  foundInScope,
  type ScopedResource,
  scopedNotFound,
  scopePredicate,
  verifiedScope,
} from '../rbac/scope-sql.js';

export interface ConversationAccess {
  readonly userId: string;
  readonly view: Scope | undefined;
  readonly queue: Scope | undefined;
  readonly branchFilter?: readonly string[] | undefined;
  /** The caller's verified customer.view: which spa-entered names the list may show and search. */
  readonly customerView?: Scope | undefined;
}

export function conversationAccessOf(
  effective: EffectivePermissions,
  userId: string,
  branchFilter?: readonly string[],
): ConversationAccess {
  const view = scopeOf(effective, 'chat.view');
  const queue = scopeOf(effective, 'chat.queue');
  if (view === undefined && queue === undefined) throw new AppException(403, PERMISSION_DENIED);
  return {
    userId,
    view: view === undefined ? undefined : verifiedScope(view),
    queue: queue === undefined ? undefined : verifiedScope(queue),
    branchFilter,
  };
}

/** Branch part only: the thread's account is linked to one of the branches. */
export const CONVERSATION_BRANCH: ScopedResource = {
  branchIn: (ids) => accountInBranches(conversations.channelAccountId, ids),
};

export const CONVERSATION_VIEW: ScopedResource = {
  ...CONVERSATION_BRANCH,
  assignedTo: (userId) => sql`EXISTS (SELECT 1 FROM customer_assignees a
    WHERE a.tenant_id = ${conversations.tenantId}
      AND a.customer_id = ${conversations.customerId} AND a.user_id = ${userId})`,
};

// No assigned/own representation: these parts cannot grant queue access.
const CONVERSATION_QUEUE: ScopedResource = CONVERSATION_BRANCH;

// Queue assignment means a Sale assignee; technician/doctor assignments do not remove a thread.
export const unassignedUserThread: SQL = sql`(${conversations.threadType} = 'user'
  AND NOT EXISTS (SELECT 1 FROM customer_assignees a
    WHERE a.tenant_id = ${conversations.tenantId} AND a.customer_id = ${conversations.customerId}
      AND a.kind = ${'sale'}))`;

/**
 * S3-06a (permissions.md §7.1 items 2c, 2d; §6 last paragraph): the queue a user may reply into
 * and be self-assigned from = chat.queue united with the `all`/`branch` part of chat.view. Never
 * `assigned`/`own` (they cannot cover a branch's queue). undefined when neither has such a part.
 */
export function queueReachOf(effective: EffectivePermissions): Scope | undefined {
  const parts = [scopeOf(effective, 'chat.queue'), scopeOf(effective, 'chat.view')];
  if (parts.some((part) => part?.all === true)) {
    return verifiedScope({ all: true, branchIds: [], assigned: false, own: false });
  }
  const branchIds = [...new Set(parts.flatMap((part) => part?.branchIds ?? []))].sort();
  if (branchIds.length === 0) return undefined;
  return verifiedScope({ all: false, branchIds, assigned: false, own: false });
}

/** Whether a queue reach (queueReachOf) covers one of `branchIds` (the account's branch list). */
export function queueCovers(reach: Scope | undefined, branchIds: readonly string[]): boolean {
  if (reach === undefined) return false;
  if (reach.all) return true;
  return branchIds.some((id) => reach.branchIds.includes(id.toLowerCase()));
}

/** Who sends and how far: chat.send, and the queue reach (S3-06a). */
export interface SendAccess {
  readonly userId: string;
  readonly send: Scope;
  readonly queueReach: Scope | undefined;
}

/** POST /conversations/:id/messages only: chat.send, OR an unassigned user thread of a branch the
 * queue reach covers (§7.1 item 2d). Retry and `done` keep chat.send alone. */
export function sendScopeWhere(access: SendAccess): SQL {
  const { userId, send, queueReach } = access;
  const sendWhere = scopePredicate(CONVERSATION_VIEW, { userId, scope: send });
  const queueWhere = scopePredicate(CONVERSATION_QUEUE, { userId, scope: queueReach });
  return sql`((${sendWhere} OR (${queueWhere} AND ${unassignedUserThread}))
    AND ${conversationNotBlockedSql()})`;
}

export function conversationScopeWhere(access: ConversationAccess): SQL {
  const { userId, view, queue, branchFilter } = access;
  const viewWhere = scopePredicate(CONVERSATION_VIEW, { userId, scope: view, branchFilter });
  const queueWhere = scopePredicate(CONVERSATION_QUEUE, { userId, scope: queue, branchFilter });
  // Threads of Zalo's own accounts and pages from before they were blocked: kept, never shown.
  return sql`((${viewWhere} OR (${queueWhere} AND ${unassignedUserThread}))
    AND ${conversationNotBlockedSql()})`;
}

export async function findConversationInScope(tx: Tx, access: ConversationAccess, id: string) {
  if (!z.uuid().safeParse(id).success) throw scopedNotFound();
  const rows = await tx
    .select({
      id: conversations.id,
      branchId: conversations.branchId,
      channelAccountId: conversations.channelAccountId,
      customerId: conversations.customerId,
      threadType: conversations.threadType,
      status: conversations.status,
      lastMessageAt: conversations.lastMessageAt,
    })
    .from(conversations)
    .where(and(eq(conversations.id, id), conversationScopeWhere(access)))
    .limit(1);
  return foundInScope(rows);
}

export async function listConversationIdsInScope(
  tx: Tx,
  access: ConversationAccess,
  options: { limit: number; unassignedOnly?: boolean },
): Promise<string[]> {
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 50) {
    throw new RangeError('limit must be an integer between 1 and 50');
  }
  // S2-13 adds cursor and DTO. The "Chưa phân công" tab also narrows chat.view branch/all.
  const rows = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        conversationScopeWhere(access),
        options.unassignedOnly ? unassignedUserThread : undefined,
      ),
    )
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
    .limit(options.limit);
  return rows.map((row) => row.id);
}
