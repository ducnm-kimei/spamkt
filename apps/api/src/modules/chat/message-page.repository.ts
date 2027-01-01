// S2-13: message page, read marker and "done" of one conversation, inside the caller's withTenant
// (RLS). Conversation checked in scope first (one 404). Explicit columns only: no provider id, no
// media source link; storage keys stay server-side (the service signs them after the transaction).
import {
  API_ERROR_CODES,
  type ConversationDoneResult,
  type MarkReadResult,
  INBOX_PAGE_MAX_LIMIT,
  type Scope,
  UNREAD_COUNT_CAP,
} from '@spamkt/shared';
import { and, desc, eq, isNull, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { conversationNotBlockedSql } from '../channel/blocked-contacts.js';
import { conversations, messages, users } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { foundInScope, type ScopeAccess, scopedNotFound, scopedWhere } from '../rbac/scope-sql.js';
import { CONVERSATION_UPDATED_EVENT, writeChatEvent } from './chat-events.js';
import {
  type ConversationAccess,
  CONVERSATION_VIEW,
  findConversationInScope,
} from './conversation-scope.js';
import { encodeInboxCursor, type InboxCursor } from './inbox-cursor.js';
import { findConversationPhoneFull } from './inbox.repository.js';
import type { StoredAttachmentRow } from './media/attachment-view.js';

/** Millisecond ISO text of a timestamptz, made in SQL (no driver date parsing). */
const isoOf = (value: SQL) =>
  sql<string>`to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** The page query, not awaited (the perf test EXPLAINs it). `limit` 1..50, else RangeError.
 * Merged echoes hidden (ERD decision 9); a recalled message keeps no content (Q-10). */
export function buildMessagePageQuery(
  tx: Tx,
  conversationId: string,
  { after, limit }: { after?: InboxCursor; limit: number },
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > INBOX_PAGE_MAX_LIMIT) {
    throw new RangeError(`Message limit must be an integer from 1 to ${INBOX_PAGE_MAX_LIMIT}`);
  }
  return tx
    .select({
      id: messages.id,
      sentAt: messages.sentAt,
      // Microseconds: a JS Date would lose them and skip or repeat rows between pages.
      cursorAt: sql<string>`to_char(${messages.sentAt} AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      direction: messages.direction,
      origin: messages.origin,
      contentKind: messages.contentKind,
      text: sql<string | null>`CASE WHEN ${messages.recalledAt} IS NULL THEN ${messages.text} END`,
      recalled: sql<boolean>`(${messages.recalledAt} IS NOT NULL)`.mapWith(Boolean),
      linkUrl: sql<
        string | null
      >`CASE WHEN ${messages.recalledAt} IS NULL THEN ${messages.linkUrl} END`,
      sendStatus: messages.sendStatus,
      sendError: messages.sendError,
      externalMessageId: messages.externalMessageId,
      sentByUserId: messages.sentByUserId,
      sentByName: users.fullName,
      senderName: messages.senderName,
    })
    .from(messages)
    .leftJoin(
      users,
      and(eq(users.tenantId, messages.tenantId), eq(users.id, messages.sentByUserId)),
    )
    .where(
      and(
        eq(messages.conversationId, conversationId),
        isNull(messages.mergedIntoId),
        // A campaign message Zalo refused or never confirmed would read as sent; the campaign's
        // recipient list keeps it. An echo turns it `sent` and it shows again.
        sql`NOT (${messages.origin} = 'campaign'
          AND coalesce(${messages.sendStatus} IN ('failed', 'unknown'), false))`,
        after === undefined
          ? undefined
          : sql`(${messages.sentAt}, ${messages.id})
              < (${after.at}::timestamptz, ${after.id}::uuid)`,
      ),
    )
    .orderBy(desc(messages.sentAt), desc(messages.id))
    .limit(limit + 1);
}

/** `phone`: the caller's customer.phone.full scope (omitted: none, so `phoneFull` is false). */
export async function listMessages(
  tx: Tx,
  access: ConversationAccess,
  conversationId: string,
  options: Parameters<typeof buildMessagePageQuery>[2],
  phone?: Scope,
) {
  const conversation = await findConversationInScope(tx, access, conversationId);
  // Same flag as the list and detail: the service masks text and sender names unless true.
  const phoneFull = await findConversationPhoneFull(tx, access, phone, conversationId);
  const rows = await buildMessagePageQuery(tx, conversationId, options);
  const page = rows.slice(0, options.limit);
  const last = page.at(-1);
  const more = rows.length > options.limit && last !== undefined;
  const nextCursor = more ? encodeInboxCursor(last.cursorAt, last.id) : null;
  return { conversation, phoneFull, rows: page, nextCursor };
}

// A type alias (tx.execute rows need an index-compatible type), assignable to the S2-09 row.
export type AttachmentRow = { [K in keyof StoredAttachmentRow]: StoredAttachmentRow[K] } & {
  messageId: string;
  fileName: string | null;
};
export async function listAttachments(tx: Tx, ids: readonly string[]): Promise<AttachmentRow[]> {
  if (ids.length === 0) return [];
  // One array-literal parameter (drizzle expands a JS array into a row); ids are message UUIDs.
  const { rows } = await tx.execute<AttachmentRow>(sql`SELECT id::text AS "id",
      message_id::text AS "messageId", kind, status, error_code AS "errorCode",
      storage_key AS "storageKey", thumbnail_key AS "thumbnailKey", mime_type AS "mimeType",
      size_bytes::int AS "sizeBytes", width, height, file_name AS "fileName" FROM attachments
    WHERE message_id = ANY(${`{${ids.join(',')}}`}::uuid[]) ORDER BY message_id, position`);
  return rows;
}

/** The caller's own marker moves to a message (default: the last one), never back. In a thread
 * without a message (opened by staff, S34-01a) it is the epoch, not the open time: an older message
 * backfilled later is still unread. The instant stays in SQL (PostgreSQL microseconds, never a JS
 * Date). */
export async function markRead(
  tx: Tx,
  access: ConversationAccess,
  conversationId: string,
  userId: string,
  messageId?: string,
): Promise<MarkReadResult> {
  if (userId !== access.userId) throw new TypeError('markRead is for the caller only');
  await findConversationInScope(tx, access, conversationId);
  const mark =
    messageId === undefined
      ? sql`(SELECT CASE WHEN last_message_id IS NULL THEN 'epoch'::timestamptz
            ELSE last_message_at END FROM conversations WHERE id = ${conversationId}::uuid)`
      : sql`(SELECT sent_at FROM messages WHERE id = ${messageId}::uuid
          AND conversation_id = ${conversationId}::uuid AND merged_into_id IS NULL LIMIT 1)`;
  const found = await tx.execute(sql`SELECT 1 AS "found" WHERE ${mark} IS NOT NULL`);
  if (found.rows.length === 0) throw scopedNotFound();
  await tx.execute(sql`INSERT INTO conversation_reads (tenant_id, conversation_id, user_id,
      last_read_at)
    SELECT current_setting('app.tenant_id')::uuid, ${conversationId}::uuid, ${userId}::uuid, ${mark}
    ON CONFLICT (tenant_id, conversation_id, user_id) DO UPDATE
      SET last_read_at = GREATEST(conversation_reads.last_read_at, EXCLUDED.last_read_at),
        updated_at = now()
      WHERE EXCLUDED.last_read_at > conversation_reads.last_read_at`);
  // Same unread rule and cap as the list (ERD decision 20).
  const { rows } = await tx.execute<{ lastReadAt: string; unreadCount: number }>(sql`SELECT
      ${isoOf(sql`r.last_read_at`)} AS "lastReadAt",
      (SELECT count(*)::int FROM (SELECT 1 FROM messages m
        WHERE m.tenant_id = r.tenant_id AND m.conversation_id = r.conversation_id
          AND m.merged_into_id IS NULL AND m.direction = 'inbound' AND m.recalled_at IS NULL
          AND m.sent_at > r.last_read_at LIMIT ${UNREAD_COUNT_CAP}) u) AS "unreadCount"
    FROM conversation_reads r
    WHERE r.conversation_id = ${conversationId}::uuid AND r.user_id = ${userId}::uuid`);
  const row = foundInScope(rows);
  return { conversationId, lastReadAt: row.lastReadAt, unreadCount: Number(row.unreadCount) };
}

/** "Done" in the chat.send scope (no queue part). Idempotent: one outbox event when the status
 * changes; status_at never moves backwards. */
export async function markDone(
  tx: Tx,
  sendAccess: ScopeAccess,
  conversationId: string,
): Promise<ConversationDoneResult> {
  if (!z.uuid().safeParse(conversationId).success) throw scopedNotFound();
  const id = eq(conversations.id, conversationId);
  const open = sql`${conversations.status} <> 'done'`;
  const shown = conversationNotBlockedSql();
  const { rows } = await tx.execute<{ id: string; statusAt: string; lastMessageAt: string }>(
    sql`UPDATE conversations SET status = 'done',
        awaiting_reply_since = NULL,
        status_at = GREATEST(status_at, statement_timestamp()), updated_at = now()
      WHERE ${scopedWhere(CONVERSATION_VIEW, sendAccess, id, open, shown)}
      RETURNING id::text AS "id", ${isoOf(sql`status_at`)} AS "statusAt",
        ${isoOf(sql`last_message_at`)} AS "lastMessageAt"`,
  );
  const changed = rows[0];
  if (changed !== undefined) {
    const { lastMessageAt, statusAt } = changed;
    const event = { conversationId: changed.id, status: 'done', lastMessageAt } as const;
    await writeChatEvent(tx, CONVERSATION_UPDATED_EVENT, event);
    return { id: changed.id, status: 'done', statusAt };
  }
  const [current] = await tx
    .select({ id: conversations.id, status: conversations.status, at: conversations.statusAt })
    .from(conversations)
    .where(scopedWhere(CONVERSATION_VIEW, sendAccess, id, shown))
    .limit(1);
  if (current === undefined) throw scopedNotFound();
  // In scope yet not updated: only a concurrent change could leave it anything but done.
  if (current.status !== 'done') throw new AppException(409, API_ERROR_CODES.CONFLICT);
  return { id: current.id, status: 'done', statusAt: current.at.toISOString() };
}
