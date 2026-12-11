// S3-08b; US-INB-13; permissions.md §7.1 item 2f; CLAUDE.md invariants 1, 2, 6, 8.
// Quick replies (message templates) inside the caller's withTenant (RLS): branch_id null is the
// whole spa, a branch id one branch (never changed: trigger branch_final). Reads filter by branch in
// SQL; the service decides who may write which place. S3-08c: the compose target of one
// conversation is found by the send predicate (sendScopeWhere), never filtered in JS; it is only
// read (no lock, no assignee, no write). Writes name only the granted columns
// (migration 0043: UPDATE title, body, updated_at, version). This module never imports the send
// path, never queues a job and never writes messages: templates are only inserted into a composer.
// S15-04c (ADR 0003 M12): the replies of one conversation follow its Zalo account's branch list
// (channel_account_branches), not conversations.branch_id: whole spa + each listed branch the
// caller covers (QuickReplyReach, permissions.md §7.13 "Tin mẫu"), with the branch name.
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
/** What a reply is rendered with: the conversation's account, its kind and its customer's name. */
export type ComposeTarget = {
  id: string;
  channelAccountId: string;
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
      conversations.channel_account_id::text AS "channelAccountId",
      conversations.thread_type AS "threadType",
      customers.display_name AS "customerName", ${phoneFullSql(viewer, phone)} AS "phoneFull"
    FROM conversations LEFT JOIN customers ON customers.tenant_id = conversations.tenant_id
      AND customers.id = conversations.customer_id
    WHERE conversations.id = ${conversationId}::uuid AND ${sendScopeWhere(access)} LIMIT 1`);
  return foundInScope(rows);
}

/** S15-04c: the listed branches whose replies one sender gets: `all` covers every one; else a
 * branch of `branchIds` (chat.send ∪ queue reach), or, with `viaRoles` (assigned/own send), a
 * branch the user holds a role at (a role without a branch covers every one). */
export interface QuickReplyReach {
  readonly userId: string;
  readonly all: boolean;
  readonly branchIds: readonly string[];
  readonly viaRoles: boolean;
}
export type ConversationQuickReplyRow = QuickReplyRow & { branchName: string | null };

/** S15-04c: the whole-spa replies and those of each branch of the account's list that `reach`
 * covers; whole spa first, then by branch name, title (any case), id. Values are parameters. */
export async function listForConversation(
  tx: Tx,
  channelAccountId: string,
  reach: QuickReplyReach,
): Promise<ConversationQuickReplyRow[]> {
  const parts: SQL[] = [];
  if (reach.branchIds.length > 0) {
    const ids = reach.branchIds.map((id) => sql`${id}::uuid`);
    parts.push(sql`cab.branch_id IN (${sql.join(ids, sql`, `)})`);
  }
  if (reach.viaRoles) {
    parts.push(sql`EXISTS (SELECT 1 FROM user_branch_roles r
      WHERE r.tenant_id = cab.tenant_id AND r.user_id = ${reach.userId}::uuid
        AND (r.branch_id IS NULL OR r.branch_id = cab.branch_id))`);
  }
  const covered: SQL = reach.all
    ? sql`true`
    : parts.length === 0
      ? sql`false`
      : sql`(${sql.join(parts, sql` OR `)})`;
  const { rows } = await tx.execute<ConversationQuickReplyRow>(sql`SELECT q.id::text AS "id",
      q.branch_id::text AS "branchId", b.name AS "branchName", q.title, q.body, q.version,
      to_char(q.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"
    FROM quick_replies q LEFT JOIN branches b ON b.tenant_id = q.tenant_id AND b.id = q.branch_id
    WHERE q.branch_id IS NULL OR q.branch_id IN (SELECT cab.branch_id
      FROM channel_account_branches cab
      WHERE cab.tenant_id = current_setting('app.tenant_id')::uuid
        AND cab.channel_account_id = ${channelAccountId}::uuid AND ${covered})
    ORDER BY q.branch_id IS NOT NULL, b.name, lower(q.title), q.id`);
  return rows;
}
