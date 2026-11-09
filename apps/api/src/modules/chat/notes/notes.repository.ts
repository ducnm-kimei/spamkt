// S3-07a; US-INB-11; permissions.md §7.1 item 2g; erd.md decision 26; CLAUDE.md invariants 2, 6, 7.
// Internal notes of one conversation, inside the caller's withTenant (RLS). Writes are scoped by the
// send predicate (sendScopeWhere: chat.send or the queue reach), reads by findConversationInScope;
// any miss is the same 404. Staff only: this module never imports the send path, never queues a
// job, never writes messages, assignees or the conversation row. INSERT names exactly the six
// granted columns (migration 0043): raw SQL, never a Drizzle insert.
import {
  CHAT_NOTE_ERROR_CODES,
  type InternalNote,
  NOTE_DELETE_WINDOW_MINUTES,
  type Scope,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { foundInScope, scopedNotFound } from '../../rbac/scope-sql.js';
import {
  type ConversationAccess,
  findConversationInScope,
  type SendAccess,
  sendScopeWhere,
} from '../conversation-scope.js';
import { encodeInboxCursor, type InboxCursor } from '../inbox-cursor.js';
import { findConversationPhoneFull } from '../inbox.repository.js';

type NoteRow = { note: InternalNote; cursorAt: string };
const isUuid = (id: string) => z.uuid().safeParse(id).success;
const deleteWindow = sql`make_interval(mins => ${NOTE_DELETE_WINDOW_MINUTES})`;

/** Notes as shown to `userId`, newest first, built in SQL (the cursor keeps the microseconds):
 * a deleted note keeps no body and no mentions (S3-07b: by name, then id); canDelete = the author,
 * not deleted, within the window by the database clock. */
async function selectNotes(tx: Tx, userId: string, where: SQL, limit: number) {
  const { rows } = await tx.execute<NoteRow>(sql`SELECT json_build_object('id', n.id,
      'conversationId', n.conversation_id,
      'createdAt', to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'author', json_build_object('id', n.author_user_id, 'name', u.full_name),
      'body', CASE WHEN n.deleted_at IS NULL THEN n.body END,
      'deleted', n.deleted_at IS NOT NULL,
      'canDelete', n.deleted_at IS NULL AND n.author_user_id = ${userId}::uuid
        AND n.created_at > now() - ${deleteWindow},
      'mentions', CASE WHEN n.deleted_at IS NULL THEN (SELECT COALESCE(json_agg(
          json_build_object('userId', m.user_id, 'name', mu.full_name)
          ORDER BY mu.full_name, m.user_id), '[]'::json)
        FROM internal_note_mentions m
        JOIN users mu ON mu.tenant_id = m.tenant_id AND mu.id = m.user_id
        WHERE m.tenant_id = n.tenant_id AND m.note_id = n.id) ELSE '[]'::json END) AS "note",
      to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
    FROM internal_notes n JOIN users u ON u.tenant_id = n.tenant_id AND u.id = n.author_user_id
    WHERE ${where} ORDER BY n.created_at DESC, n.id DESC LIMIT ${limit}`);
  return rows;
}

/** The conversation a note may be written to or deleted from (send scope), else the same 404. */
export async function findNoteTarget(tx: Tx, access: SendAccess, conversationId: string) {
  if (!isUuid(conversationId)) throw scopedNotFound();
  const { rows } = await tx.execute<{ id: string; branchId: string }>(sql`SELECT id::text AS "id",
      branch_id::text AS "branchId" FROM conversations
    WHERE id = ${conversationId}::uuid AND ${sendScopeWhere(access)} LIMIT 1`);
  return foundInScope(rows);
}

/** Writes the note, then runs `then(noteId)` (S3-07b: the mentions) before reading it back. */
export async function insertNote<T>(
  tx: Tx,
  input: { conversationId: string; branchId: string; authorUserId: string; body: string },
  then: (noteId: string) => Promise<T>,
): Promise<{ note: InternalNote; result: T }> {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO internal_notes (id, tenant_id, conversation_id, branch_id,
      author_user_id, body)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${input.conversationId}::uuid,
      ${input.branchId}::uuid, ${input.authorUserId}::uuid, ${input.body})`);
  const result = await then(id);
  const [row] = await selectNotes(tx, input.authorUserId, sql`n.id = ${id}::uuid`, 1);
  return { note: row!.note, result };
}

/** `phone`: the caller's customer.phone.full scope (the service masks bodies unless phoneFull). */
export async function listNotes(
  tx: Tx,
  access: ConversationAccess,
  conversationId: string,
  { after, limit }: { after: InboxCursor | undefined; limit: number },
  phone: Scope | undefined,
) {
  await findConversationInScope(tx, access, conversationId);
  const phoneFull = await findConversationPhoneFull(tx, access, phone, conversationId);
  const older =
    after === undefined
      ? sql`true`
      : sql`(n.created_at, n.id) < (${after.at}::timestamptz, ${after.id}::uuid)`;
  const where = sql`n.conversation_id = ${conversationId}::uuid AND ${older}`;
  const rows = await selectNotes(tx, access.userId, where, limit + 1);
  const last = rows.length > limit ? rows[limit - 1] : undefined;
  const nextCursor = last === undefined ? null : encodeInboxCursor(last.cursorAt, last.note.id);
  return { phoneFull, notes: rows.slice(0, limit).map((r) => r.note), nextCursor };
}

/** Soft delete by its author within the window. `false`: already deleted by them (nothing
 * written). Another author's, missing or out of scope: 404; too old: 409 NOTE_DELETE_EXPIRED. */
export async function softDeleteNote(
  tx: Tx,
  access: SendAccess,
  conversationId: string,
  noteId: string,
): Promise<boolean> {
  await findNoteTarget(tx, access, conversationId);
  if (!isUuid(noteId)) throw scopedNotFound();
  const mine = sql`id = ${noteId}::uuid AND conversation_id = ${conversationId}::uuid
    AND author_user_id = ${access.userId}::uuid`;
  const { rows } = await tx.execute(sql`UPDATE internal_notes
    SET deleted_at = now(), updated_at = now()
    WHERE ${mine} AND deleted_at IS NULL AND created_at > now() - ${deleteWindow} RETURNING id`);
  if (rows.length > 0) return true;
  const { rows: found } = await tx.execute<{ deleted: boolean }>(
    sql`SELECT (deleted_at IS NOT NULL) AS "deleted" FROM internal_notes WHERE ${mine}`,
  );
  if (foundInScope(found).deleted) return false;
  throw new AppException(409, CHAT_NOTE_ERROR_CODES.NOTE_DELETE_EXPIRED);
}
