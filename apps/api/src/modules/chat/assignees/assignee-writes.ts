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
// S3-06b (US-INB-10; permissions.md §7.1 items 2b, 6; Q-36 default): managers (chat.assign) add,
// remove and transfer (DELETE + INSERT, never UPDATE) through a 1-1 conversation: assignTarget
// scopes and locks, changeAssignees writes; a 422/409 rolls the caller's transaction back.
// S3-06c (brainstorm §3 item 10): a manual assignment notifies the assignee (notifications kind
// `assigned`, ids only) in the same transaction, never the actor themselves; the automatic one,
// a removal and a repeat (200) notify nobody. Not in the realtime consumer: every api instance
// gets every event and would write it again.
import {
  ASSIGNEE_CANDIDATES_MAX,
  type Assignee,
  CHAT_ASSIGN_ERROR_CODES,
  CUSTOMER_ERROR_CODES,
  scopeOf,
} from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { conversationNotBlockedSql } from '../../channel/blocked-contacts.js';
import { type CUSTOMER_ASSIGNEE_KINDS, conversations } from '../../../db/schema/index.js';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { AuditWriter } from '../../audit/audit-writer.js';
import {
  accountInBranches,
  staffAtAccountBranches,
} from '../../channel/channel-health.repository.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import {
  foundInScope,
  type ScopeAccess,
  scopedNotFound,
  scopePredicate,
} from '../../rbac/scope-sql.js';
import {
  CUSTOMER_ASSIGNEES_CHANGED_EVENT,
  NOTIFICATIONS_CHANGED_EVENT,
  writeChatEvent,
} from '../chat-events.js';
import {
  CONVERSATION_BRANCH,
  conversationAccessOf,
  findConversationInScope,
} from '../conversation-scope.js';
import { enqueueNotificationPush } from '../notifications/notifications.repository.js';

type AssigneeKind = (typeof CUSTOMER_ASSIGNEE_KINDS)[number];

/** Locks the customer row: taken before any conversation lock by every assignee writer. */
export async function lockCustomer(tx: Tx, customerId: string): Promise<boolean> {
  // S3-11c: recheck after a concurrent merge; never assign to a merged customer.
  const { rows } = await tx.execute(sql`SELECT 1 FROM customers
    WHERE id = ${customerId} AND merged_into_id IS NULL FOR NO KEY UPDATE`);
  return rows.length > 0;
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

/** History row + audit of one assignee change (no outbox), in the caller's transaction; returns
 * the id of the history row. */
async function recordAssigneeEvent(
  tx: Tx,
  audit: AuditWriter,
  change: Omit<AssigneeChange, 'queueBefore' | 'queueAfter'>,
): Promise<string> {
  const { customerId, conversationId, userId, kind, action, source, actorUserId, mode } = change;
  const eventId = uuidv7();
  await tx.execute(sql`INSERT INTO customer_assignee_events (id, tenant_id, customer_id, user_id,
      kind, action, source, actor_user_id, conversation_id)
    VALUES (${eventId}, current_setting('app.tenant_id')::uuid, ${customerId}, ${userId},
      ${kind}, ${action}, ${source}, ${actorUserId}, ${conversationId})`);
  const fields = { userId, kind, mode, conversationId };
  const added = action === 'assigned';
  await audit.record(tx, {
    action: added ? 'customer.assignee_added' : 'customer.assignee_removed',
    actor: { kind: 'user', id: actorUserId },
    objectId: customerId,
    ...(added ? { after: fields } : { before: fields }),
  });
  return eventId;
}

/** The `assigned` notification of a manual assignment (one per history row: dedupe_key), unless
 * the assignee is the actor. Ids only: the reader resolves names through the API. */
export async function notifyAssigned(
  tx: Tx,
  input: {
    readonly targetUserId: string;
    readonly actorUserId: string;
    readonly conversationId: string;
    readonly customerId: string;
    readonly eventId: string;
  },
): Promise<void> {
  const { targetUserId, actorUserId, conversationId, customerId, eventId } = input;
  if (targetUserId === actorUserId) return;
  // S3-15e1 (US-PUSH-03; brainstorm §3.7; invariants 1, 2): enqueue only a new row.
  const id = uuidv7();
  const inserted = await tx.execute(sql`INSERT INTO notifications (id, tenant_id, user_id, kind,
      conversation_id, ref_id, dedupe_key)
    VALUES (${id}, current_setting('app.tenant_id')::uuid, ${targetUserId}, 'assigned',
      ${conversationId}, ${customerId}, ${`assigned:${eventId}`})
    ON CONFLICT (tenant_id, user_id, dedupe_key) DO NOTHING`);
  // S3-07b: the bell of the assignee changed (phase c fans it out).
  if (inserted.rowCount === 1) {
    await enqueueNotificationPush(tx, id);
    await writeChatEvent(tx, NOTIFICATIONS_CHANGED_EVENT, { userIds: [targetUserId] });
  }
}

/** History row + audit + outbox of one assignee change, in the caller's transaction. */
export async function recordAssigneeChange(
  tx: Tx,
  audit: AuditWriter,
  change: AssigneeChange,
): Promise<void> {
  await recordAssigneeEvent(tx, audit, change);
  const added = change.action === 'assigned';
  await writeChatEvent(tx, CUSTOMER_ASSIGNEES_CHANGED_EVENT, {
    customerId: change.customerId,
    conversationId: change.conversationId,
    addedUserIds: added ? [change.userId] : [],
    removedUserIds: added ? [] : [change.userId],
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

/** The creator becomes the customer's `sale` (assigned by themselves) with its history row
 * (source `system`, no conversation). Only ever the creator, only `sale`. */
export async function insertSelfSaleAssignee(
  tx: Tx,
  customerId: string,
  userId: string,
): Promise<void> {
  await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind,
      assigned_by)
    VALUES (current_setting('app.tenant_id')::uuid, ${customerId}::uuid, ${userId}::uuid, 'sale',
      ${userId}::uuid)`);
  await tx.execute(sql`INSERT INTO customer_assignee_events (id, tenant_id, customer_id, user_id,
      kind, action, source, actor_user_id, conversation_id)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${customerId}::uuid,
      ${userId}::uuid, 'sale', 'assigned', 'system', ${userId}::uuid, NULL)`);
}

// S3-06b: the list and the manager writes (chat.assign).
const uuid = z.uuid();

/** The customer's assignees, `sale` first, then oldest first: id, full name, kind, mode, since. */
export async function listAssignees(tx: Tx, customerId: string): Promise<Assignee[]> {
  type Row = Omit<Assignee, 'mode' | 'assignedAt'> & { auto: boolean; at: Date | string };
  const { rows } = await tx.execute<Row>(sql`SELECT a.user_id AS "userId", u.full_name AS "name",
      a.kind, a.assigned_by IS NULL AS "auto", a.created_at AS "at"
    FROM customer_assignees a JOIN users u ON u.tenant_id = a.tenant_id AND u.id = a.user_id
    WHERE a.customer_id = ${customerId}
    ORDER BY array_position(ARRAY['sale', 'technician', 'doctor'], a.kind), a.created_at, a.user_id`);
  return rows.map(({ auto, at, ...row }) => ({
    ...row,
    mode: auto ? 'auto' : 'manual',
    assignedAt: new Date(at).toISOString(),
  }));
}

/** A 1-1 conversation whose customer's assignees a manager may change (customer locked). */
export interface AssignTarget {
  readonly id: string;
  readonly customerId: string;
}

/**
 * The conversation `id` within `assign` (chat.assign: only `all`/`branch` can match, the resource
 * has no assigned/own part), 1-1, with no other 1-1 thread of the customer outside that scope (Q-36
 * default (a)); otherwise the scoped 404. S15-04b (ADR 0003 M5): each thread's branches are its
 * own Zalo account's branch list (channel_account_branches), not conversations.branch_id. No lock (S3-17b: also the scope of canAssign and of the
 * candidates, brainstorm §3.2).
 */
export async function findAssignTarget(
  tx: Tx,
  assign: ScopeAccess,
  id: string,
): Promise<AssignTarget> {
  if (!uuid.safeParse(id).success) throw scopedNotFound();
  const otherInScope = scopePredicate(
    { branchIn: (ids) => accountInBranches(sql`o.channel_account_id`, ids) },
    assign,
  );
  const rows = await tx
    .select({
      id: conversations.id,
      customerId: conversations.customerId,
    })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, id),
        eq(conversations.threadType, 'user'),
        scopePredicate(CONVERSATION_BRANCH, assign),
        conversationNotBlockedSql(),
        sql`NOT EXISTS (SELECT 1 FROM conversations o WHERE o.tenant_id = ${conversations.tenantId}
          AND o.customer_id = ${conversations.customerId} AND o.thread_type = 'user'
          AND NOT ${otherInScope})`,
      ),
    )
    .limit(1);
  const { customerId, ...found } = foundInScope(rows);
  if (customerId === null) throw scopedNotFound();
  return { ...found, customerId };
}

/** findAssignTarget, then the customer lock, before any assignee read (409 once merged). */
export async function assignTarget(tx: Tx, assign: ScopeAccess, id: string): Promise<AssignTarget> {
  const target = await findAssignTarget(tx, assign, id);
  if (!(await lockCustomer(tx, target.customerId))) {
    throw new AppException(409, CUSTOMER_ERROR_CODES.CUSTOMER_MERGED);
  }
  return target;
}

// S3-17b; US-INB-10; brainstorm §3.2; CLAUDE.md invariants 1, 2, 3, 7. A suggestion list for the
// manager's picker: active staff with a role at a branch of the account's list or chain-wide (as
// insertEligible, S15-04b), not yet an assignee of the customer, matching `q` literally, whose OWN
// effective permissions hold chat.view; by name, at most ASSIGNEE_CANDIDATES_MAX of the first 50. Whether a candidate would
// see the conversation once assigned is checked only by the POST (insertEligible, 422): no lock,
// no trial insert here. Ids and full names only.
const CANDIDATE_WINDOW = 50;

/** S15-04b (ADR 0003 M5): `u` has a role chain-wide or at a branch of the target account's list. */
const staffAtTarget = (target: AssignTarget) =>
  staffAtAccountBranches(
    sql`u.id`,
    sql`(SELECT c.channel_account_id FROM conversations c WHERE c.id = ${target.id}::uuid)`,
  );
const likeEscaped = (q: string) => q.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function listAssigneeCandidates(
  tx: Tx,
  target: AssignTarget,
  q: string | undefined,
): Promise<{ userId: string; name: string }[]> {
  type Staff = { userId: string; name: string };
  const name = q ? sql`u.full_name ILIKE '%' || ${likeEscaped(q)} || '%'` : sql`true`;
  const { rows } = await tx.execute<Staff>(sql`SELECT u.id::text AS "userId",
      u.full_name AS "name" FROM users u
    WHERE u.status = 'active' AND ${name} AND ${staffAtTarget(target)}
      AND NOT EXISTS (SELECT 1 FROM customer_assignees a
        WHERE a.customer_id = ${target.customerId} AND a.user_id = u.id)
    ORDER BY u.full_name, u.id LIMIT ${CANDIDATE_WINDOW}`);
  const found: Staff[] = [];
  for (const row of rows) {
    if (found.length === ASSIGNEE_CANDIDATES_MAX) break;
    const loaded = await loadEffectivePermissions(tx, row.userId);
    if (loaded !== undefined && scopeOf(loaded.effective, 'chat.view') !== undefined) {
      found.push(row);
    }
  }
  return found;
}

const { ASSIGNEE_EXISTS, ASSIGNEE_NOT_ELIGIBLE } = CHAT_ASSIGN_ERROR_CODES;
const notEligible = () => new AppException(422, ASSIGNEE_NOT_ELIGIBLE);

/** True when the customer has no `sale` assignee (its 1-1 threads are in the queue). */
async function inQueue(tx: Tx, customerId: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 FROM customer_assignees
    WHERE customer_id = ${customerId} AND kind = 'sale' LIMIT 1`);
  return rows.length === 0;
}

/** Inserts an eligible assignee: active with a role at a branch of the account's list or chain-wide
 * (RLS hides another tenant's user), then, once inserted, its OWN effective permissions reach the conversation. */
async function insertEligible(tx: Tx, target: AssignTarget, row: AssigneeRow): Promise<void> {
  const { userId, kind, actorUserId } = row;
  const { rows } = await tx.execute(sql`SELECT 1 FROM users u WHERE u.id = ${userId}
    AND u.status = 'active' AND ${staffAtTarget(target)}`);
  if (rows.length === 0) throw notEligible();
  await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind,
      assigned_by)
    VALUES (current_setting('app.tenant_id')::uuid, ${target.customerId}, ${userId}, ${kind},
      ${actorUserId})`);
  const loaded = await loadEffectivePermissions(tx, userId);
  if (loaded === undefined) throw notEligible();
  // US-INB-10: the assignee needs chat.view (queue-only access is not enough: a sale assignee
  // removes the thread from the queue). Any refusal below is 422, never the manager's 403.
  if (scopeOf(loaded.effective, 'chat.view') === undefined) throw notEligible();
  try {
    await findConversationInScope(tx, conversationAccessOf(loaded.effective, userId), target.id);
  } catch (error) {
    const refused = error instanceof AppException && [403, 404].includes(error.getStatus());
    throw refused ? notEligible() : error;
  }
}

interface AssigneeRow {
  readonly userId: string;
  readonly kind: AssigneeKind;
  readonly actorUserId: string;
}

/**
 * One manager request on `target`'s customer, in the caller's transaction: remove `remove` (the
 * scoped 404 when not an assignee), then add `add.userId` with `add.kind` or the removed kind
 * (transfer). Adding an assignee again with the same kind and removing nothing writes nothing
 * (false); already an assignee otherwise: 409; not eligible: 422. One history row and audit per
 * change (`manager`, `manual`), one outbox event per request with the queue before and after.
 */
export async function changeAssignees(
  tx: Tx,
  audit: AuditWriter,
  target: AssignTarget,
  change: {
    readonly actorUserId: string;
    readonly remove?: string;
    readonly add?: { readonly userId: string; readonly kind?: AssigneeKind };
  },
): Promise<boolean> {
  const { customerId, id: conversationId } = target;
  // Path/body ids may arrive upper-case (z.uuid() accepts it); events and comparisons use lower-case.
  const actorUserId = change.actorUserId.toLowerCase();
  const remove = change.remove?.toLowerCase();
  const add =
    change.add === undefined
      ? undefined
      : { ...change.add, userId: change.add.userId.toLowerCase() };
  const base = {
    customerId,
    conversationId,
    actorUserId,
    source: 'manager',
    mode: 'manual',
  } as const;
  const record = (userId: string, kind: AssigneeKind, action: 'assigned' | 'unassigned') =>
    recordAssigneeEvent(tx, audit, { ...base, userId, kind, action });
  const queueBefore = await inQueue(tx, customerId);
  let kind = add?.kind;
  if (remove !== undefined) {
    if (!uuid.safeParse(remove).success) throw scopedNotFound();
    const { rows } = await tx.execute<{ kind: AssigneeKind }>(sql`DELETE FROM customer_assignees
      WHERE customer_id = ${customerId} AND user_id = ${remove} RETURNING kind`);
    kind = foundInScope(rows).kind;
    await record(remove, kind, 'unassigned');
  }
  if (add !== undefined && kind !== undefined) {
    const { rows } = await tx.execute<{ kind: AssigneeKind }>(sql`SELECT kind
      FROM customer_assignees WHERE customer_id = ${customerId} AND user_id = ${add.userId}`);
    if (rows[0]?.kind === kind && remove === undefined) return false;
    if (rows.length > 0) throw new AppException(409, ASSIGNEE_EXISTS);
    await insertEligible(tx, target, { userId: add.userId, kind, actorUserId });
    const eventId = await record(add.userId, kind, 'assigned');
    await notifyAssigned(tx, {
      targetUserId: add.userId,
      actorUserId,
      conversationId,
      customerId,
      eventId,
    });
  }
  await writeChatEvent(tx, CUSTOMER_ASSIGNEES_CHANGED_EVENT, {
    customerId,
    conversationId,
    addedUserIds: add === undefined ? [] : [add.userId],
    removedUserIds: remove === undefined ? [] : [remove],
    queueBefore,
    queueAfter: await inQueue(tx, customerId),
  });
  return true;
}

/** Caller holds both customer locks (S3-11 merge); a user already assigned to the kept customer
 * keeps that kind. Merge history replaces assignment events; caller handles audit and outbox. */
export async function mergeAssignees(
  tx: Tx,
  keptId: string,
  mergedId: string,
): Promise<{ added: string[] }> {
  const { rows } = await tx.execute<{ user_id: string }>(sql`INSERT INTO customer_assignees
    (tenant_id, customer_id, user_id, kind, assigned_by, created_at)
    SELECT tenant_id, ${keptId}, user_id, kind, assigned_by, created_at FROM customer_assignees
      WHERE customer_id = ${mergedId}
    ON CONFLICT (tenant_id, customer_id, user_id) DO NOTHING RETURNING user_id`);
  await tx.execute(sql`DELETE FROM customer_assignees WHERE customer_id = ${mergedId}`);
  return { added: rows.map((row) => row.user_id) };
}
