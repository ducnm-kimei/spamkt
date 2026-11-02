// conversation-scope: S2-04; erd.md decision 11; permissions.md §1, §4, §5, §7.1, §8; CLAUDE.md invariant 2.
// Runs inside the caller's withTenant transaction, with RLS underneath.
// No endpoint or DTO here: S2-13 builds on this helper.
import { type EffectivePermissions, type Scope, scopeOf } from '@spamkt/shared';
import { and, desc, eq, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { conversations } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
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

export const CONVERSATION_VIEW: ScopedResource = {
  branchId: conversations.branchId,
  assignedTo: (userId) => sql`EXISTS (SELECT 1 FROM customer_assignees a
    WHERE a.tenant_id = ${conversations.tenantId}
      AND a.customer_id = ${conversations.customerId} AND a.user_id = ${userId})`,
};

// No assigned/own representation: these parts cannot grant queue access.
const CONVERSATION_QUEUE: ScopedResource = { branchId: conversations.branchId };

// Queue assignment means a Sale assignee; technician/doctor assignments do not remove a thread.
export const unassignedUserThread: SQL = sql`(${conversations.threadType} = 'user'
  AND NOT EXISTS (SELECT 1 FROM customer_assignees a
    WHERE a.tenant_id = ${conversations.tenantId} AND a.customer_id = ${conversations.customerId}
      AND a.kind = ${'sale'}))`;

export function conversationScopeWhere(access: ConversationAccess): SQL {
  const { userId, view, queue, branchFilter } = access;
  const viewWhere = scopePredicate(CONVERSATION_VIEW, { userId, scope: view, branchFilter });
  const queueWhere = scopePredicate(CONVERSATION_QUEUE, { userId, scope: queue, branchFilter });
  return sql`(${viewWhere} OR (${queueWhere} AND ${unassignedUserThread}))`;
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
