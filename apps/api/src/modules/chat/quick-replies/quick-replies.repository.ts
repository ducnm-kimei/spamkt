// S3-08b; US-INB-13; permissions.md §7.1 item 2f; CLAUDE.md invariants 1, 2, 6, 8.
// Quick replies (message templates) inside the caller's withTenant (RLS): branch_id null is the
// whole spa, a branch id one branch (never changed: trigger branch_final). Reads filter by branch in
// SQL; the service decides who may write which place. S3-08c: the compose target of one
// conversation is found by the send predicate (sendScopeWhere), never filtered in JS; it is only
// read (no lock, no assignee, no write). Writes name only the granted columns
// (migration 0043: UPDATE title, body, updated_at, version). This module never imports the send
// path, never queues a job and never writes messages: templates are only inserted into a composer.
import type { Scope } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';
import { foundInScope, scopedNotFound } from '../../rbac/scope-sql.js';
import { type SendAccess, sendScopeWhere } from '../conversation-scope.js';
import { phoneFullSql } from '../inbox.repository.js';

export type QuickReplyRow = {
  id: string;
  branchId: string | null;
  title: string;
  body: string;
  version: number;
  updatedAt: string;
};
/** Branches whose replies the caller may read (besides the whole-spa ones). */
export interface ReadableBranches {
  all: boolean;
  branchIds: readonly string[];
}
/** What a reply is rendered with: the conversation's branch, its kind and its customer's name. */
export type ComposeTarget = {
  id: string;
  branchId: string;
  threadType: 'user' | 'group';
  customerName: string | null;
  phoneFull: boolean;
};

const TITLE_KEY = 'quick_replies_title_key';
const isUuid = (id: string) => z.uuid().safeParse(id).success;
const COLUMNS = sql`id::text AS "id", branch_id::text AS "branchId", title, body, version,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"`;

/** True when `error` (or a driver cause, at most 5 levels) is the unique title of one place. */
export function isTitleTaken(error: unknown): boolean {
  let e: unknown = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth += 1) {
    const x = e as { code?: string; constraint?: string; cause?: unknown };
    if (x.code === '23505' && x.constraint === TITLE_KEY) return true;
    e = x.cause;
  }
  return false;
}

/** Serializes creates of one tenant until commit (no lock on `tenants`: erd.md lock order). */
export async function lockTenantQuickReplies(tx: Tx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(
    hashtextextended('quick_replies:' || current_setting('app.tenant_id'), 0))`);
}

export async function countQuickReplies(tx: Tx): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(
    sql`SELECT count(*)::int AS "n" FROM quick_replies`,
  );
  return rows[0]!.n;
}

/** The branch exists in this tenant (RLS) and is active. */
export async function isActiveBranch(tx: Tx, branchId: string): Promise<boolean> {
  const { rows } = await tx.execute(
    sql`SELECT 1 FROM branches WHERE id = ${branchId}::uuid AND status = 'active'`,
  );
  return rows.length > 0;
}

export async function insertQuickReply(
  tx: Tx,
  input: { branchId: string | null; title: string; body: string; createdBy: string },
): Promise<QuickReplyRow> {
  const { rows } = await tx.execute<QuickReplyRow>(sql`INSERT INTO quick_replies
      (id, tenant_id, branch_id, title, body, created_by)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${input.branchId}::uuid,
      ${input.title}, ${input.body}, ${input.createdBy}::uuid)
    RETURNING ${COLUMNS}`);
  return rows[0]!;
}

/** undefined: missing, another tenant's (RLS) or not a uuid. */
export async function findQuickReply(tx: Tx, id: string): Promise<QuickReplyRow | undefined> {
  if (!isUuid(id)) return undefined;
  const { rows } = await tx.execute<QuickReplyRow>(
    sql`SELECT ${COLUMNS} FROM quick_replies WHERE id = ${id}::uuid`,
  );
  return rows[0];
}

/** undefined: `version` is no longer the stored one (or the row is gone). */
export async function updateQuickReply(
  tx: Tx,
  id: string,
  version: number,
  next: { title: string; body: string },
): Promise<QuickReplyRow | undefined> {
  const { rows } = await tx.execute<QuickReplyRow>(sql`UPDATE quick_replies
    SET title = ${next.title}, body = ${next.body}, version = version + 1, updated_at = now()
    WHERE id = ${id}::uuid AND version = ${version}
    RETURNING ${COLUMNS}`);
  return rows[0];
}

export async function deleteQuickReply(tx: Tx, id: string): Promise<boolean> {
  const { rows } = await tx.execute(
    sql`DELETE FROM quick_replies WHERE id = ${id}::uuid RETURNING id`,
  );
  return rows.length > 0;
}

/** The whole-spa replies and those of `readable`, whole spa first, then by title (any case). */
export async function listQuickReplies(
  tx: Tx,
  readable: ReadableBranches,
): Promise<QuickReplyRow[]> {
  const ids = readable.branchIds.map((id) => sql`${id}::uuid`);
  const where: SQL = readable.all
    ? sql`true`
    : ids.length === 0
      ? sql`branch_id IS NULL`
      : sql`(branch_id IS NULL OR branch_id IN (${sql.join(ids, sql`, `)}))`;
  const { rows } = await tx.execute<QuickReplyRow>(sql`SELECT ${COLUMNS} FROM quick_replies
    WHERE ${where} ORDER BY branch_id IS NOT NULL, lower(title), id`);
  return rows;
}

/** S3-08c: the conversation the caller may send into (chat.send ∪ the queue), with the name and
 * the phoneFull flag of the inbox (customer.phone.full); any miss is the same 404. One query. */
export async function findComposeTarget(
  tx: Tx,
  access: SendAccess,
  phone: Scope | undefined,
  conversationId: string,
): Promise<ComposeTarget> {
  if (!isUuid(conversationId)) throw scopedNotFound();
  // phoneFullSql reads only the user id of its access (no view or queue part here).
  const viewer = { userId: access.userId, view: undefined, queue: undefined };
  const { rows } = await tx.execute<ComposeTarget>(sql`SELECT conversations.id::text AS "id",
      conversations.branch_id::text AS "branchId", conversations.thread_type AS "threadType",
      customers.display_name AS "customerName", ${phoneFullSql(viewer, phone)} AS "phoneFull"
    FROM conversations LEFT JOIN customers ON customers.tenant_id = conversations.tenant_id
      AND customers.id = conversations.customer_id
    WHERE conversations.id = ${conversationId}::uuid AND ${sendScopeWhere(access)} LIMIT 1`);
  return foundInScope(rows);
}

/** S3-08c: the whole-spa replies and those of `branchId`, in the order of the settings list. */
export async function listForConversationBranch(
  tx: Tx,
  branchId: string,
): Promise<QuickReplyRow[]> {
  return listQuickReplies(tx, { all: false, branchIds: [branchId] });
}
