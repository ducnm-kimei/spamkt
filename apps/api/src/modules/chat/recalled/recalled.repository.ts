// S3-09b (US-INB-16, Q-10; permissions.md §5, §7.1; CLAUDE.md invariants 1, 2, 7): one recalled
// message of one conversation, inside the caller's withTenant (RLS). ONE statement: the
// conversation in the chat.view ∪ queue scope AND the branch in the chat.recalled.view scope;
// anything else (not recalled, a merged echo, another conversation's message, a malformed id,
// out of either scope, another tenant's) is the same 404. Explicit columns only: no provider id,
// no client id, no media source link.
import type { Scope } from '@spamkt/shared';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { conversations, messages } from '../../../db/schema/index.js';
import type { Tx } from '../../../platform/db/index.js';
import { foundInScope, scopedNotFound, scopePredicate } from '../../rbac/scope-sql.js';
import { type ConversationAccess, conversationScopeWhere } from '../conversation-scope.js';

const isUuid = (value: string) => z.uuid().safeParse(value).success;

/** `recalled`: the caller's verified chat.recalled.view scope (branch/all). */
export async function findRecalledMessage(
  tx: Tx,
  access: ConversationAccess,
  recalled: Scope,
  conversationId: string,
  messageId: string,
) {
  if (!isUuid(conversationId) || !isUuid(messageId)) throw scopedNotFound();
  const rows = await tx
    .select({
      id: messages.id,
      conversationId: messages.conversationId,
      sentAt: messages.sentAt,
      recalledAt: messages.recalledAt,
      direction: messages.direction,
      origin: messages.origin,
      contentKind: messages.contentKind,
      text: messages.text,
      linkUrl: messages.linkUrl,
      senderName: messages.senderName,
    })
    .from(messages)
    .innerJoin(
      conversations,
      and(
        eq(conversations.tenantId, messages.tenantId),
        eq(conversations.id, messages.conversationId),
      ),
    )
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.conversationId, conversationId),
        isNotNull(messages.recalledAt),
        isNull(messages.mergedIntoId),
        conversationScopeWhere(access),
        scopePredicate(
          { branchId: conversations.branchId },
          { userId: access.userId, scope: recalled },
        ),
      ),
    )
    .limit(1);
  const row = foundInScope(rows);
  return { ...row, recalledAt: row.recalledAt! };
}
export type RecalledMessageRow = Awaited<ReturnType<typeof findRecalledMessage>>;
