// S3-06a; US-INB-09; permissions.md §7.1 items 2b-2e; erd.md decisions 21, 22; CLAUDE.md
// invariants 2, 3, 6, 8. The ONLY writer of customer_assignees (test/send-path-boundary.test.ts).
// Runs inside the caller's withTenant transaction (RLS underneath), never opens one.
// - Lock order: the customer row first (FOR NO KEY UPDATE: it serializes the writers of one
//   customer's assignees without blocking the FOR KEY SHARE of foreign keys pointing at it), then
//   the conversation, as ingest does (UPDATE customers, then the conversation lock).
// - The first reply into the queue assigns only the sender, always as `sale`, only when the
//   customer has no `sale` yet (NOT EXISTS under the customer lock: one winner, the others see 0
//   rows); a sender already assigned with another kind stays as is (the PK has no kind).
// - Every change writes its history row, its audit event and its outbox event in the same
//   transaction: ids and closed codes only, never a name, a phone or a message text.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { CUSTOMER_ASSIGNEE_KINDS } from '../../../db/schema/index.js';
import type { Tx } from '../../../platform/db/index.js';
import type { AuditWriter } from '../../audit/audit-writer.js';
import { CUSTOMER_ASSIGNEES_CHANGED_EVENT, writeChatEvent } from '../chat-events.js';

type AssigneeKind = (typeof CUSTOMER_ASSIGNEE_KINDS)[number];

/** Locks the customer row: taken before any conversation lock by every assignee writer. */
export async function lockCustomer(tx: Tx, customerId: string): Promise<void> {
  await tx.execute(sql`SELECT 1 FROM customers WHERE id = ${customerId} FOR NO KEY UPDATE`);
}

/** One added or removed assignee, with what caused it (S3-06b reuses it for `manager`). */
export interface AssigneeChange {
  readonly customerId: string;
  readonly conversationId: string;
  readonly userId: string;
  readonly kind: AssigneeKind;
  readonly action: 'assigned' | 'unassigned';
  readonly source: 'self_first_reply' | 'manager';
  readonly actorUserId: string;
  readonly mode: 'auto' | 'manual';
  /** The conversation was in the unassigned queue before / after the change. */
  readonly queueBefore: boolean;
  readonly queueAfter: boolean;
}

/** History row + audit + outbox of one assignee change, in the caller's transaction. */
export async function recordAssigneeChange(
  tx: Tx,
  audit: AuditWriter,
  change: AssigneeChange,
): Promise<void> {
  const { customerId, conversationId, userId, kind, action, source, actorUserId, mode } = change;
  await tx.execute(sql`INSERT INTO customer_assignee_events (id, tenant_id, customer_id, user_id,
      kind, action, source, actor_user_id, conversation_id)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${customerId}, ${userId},
      ${kind}, ${action}, ${source}, ${actorUserId}, ${conversationId})`);
  const fields = { userId, kind, mode, conversationId };
  const added = action === 'assigned';
  await audit.record(tx, {
    action: added ? 'customer.assignee_added' : 'customer.assignee_removed',
    actor: { kind: 'user', id: actorUserId },
    objectId: customerId,
    ...(added ? { after: fields } : { before: fields }),
  });
  await writeChatEvent(tx, CUSTOMER_ASSIGNEES_CHANGED_EVENT, {
    customerId,
    conversationId,
    addedUserIds: added ? [userId] : [],
    removedUserIds: added ? [] : [userId],
    queueBefore: change.queueBefore,
    queueAfter: change.queueAfter,
  });
}

/**
 * The sender of the first reply into the queue becomes the customer's `sale` (true), unless the
 * customer already has one or the sender is already an assignee of another kind (false, nothing
 * written). The caller holds the customer lock (lockCustomer) and has just queued the message.
 */
export async function autoAssignFirstReply(
  tx: Tx,
  audit: AuditWriter,
  input: { readonly customerId: string; readonly userId: string; readonly conversationId: string },
): Promise<boolean> {
  const { customerId, userId, conversationId } = input;
  const inserted = await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id,
      user_id, kind, assigned_by)
    SELECT current_setting('app.tenant_id')::uuid, ${customerId}, ${userId}, 'sale', NULL
    WHERE NOT EXISTS (SELECT 1 FROM customer_assignees
      WHERE customer_id = ${customerId} AND kind = 'sale')
    ON CONFLICT (tenant_id, customer_id, user_id) DO NOTHING`);
  if (inserted.rowCount !== 1) return false;
  await recordAssigneeChange(tx, audit, {
    customerId,
    conversationId,
    userId,
    kind: 'sale',
    action: 'assigned',
    source: 'self_first_reply',
    actorUserId: userId,
    mode: 'auto',
    queueBefore: true,
    queueAfter: false,
  });
  return true;
}
