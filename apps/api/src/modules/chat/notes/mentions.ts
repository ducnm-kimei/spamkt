// S3-07b; US-INB-12; permissions.md §7.1 item 2g; erd.md internal_note_mentions, notifications;
// CLAUDE.md invariants 2, 3, 7. Who may be mentioned in a note of one conversation, inside the
// caller's withTenant (RLS hides other tenants): an active staff member with a role chain-wide or
// at a branch of the conversation's Zalo account list (S15-04b, ADR 0003 M5; the SQL prefilter, as
// assignee-writes insertEligible), whose OWN effective permissions, read in this transaction,
// reach the conversation through findConversationInScope. Never inferred by hand, never the permission cache. A refused id is
// one 422 MENTION_NOT_ALLOWED whatever the reason (no leak of the conversation or of the user);
// the caller's transaction rolls the note back. Notifications carry ids and codes only.
import { CHAT_NOTE_ERROR_CODES, MENTIONABLE_MAX } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { staffAtAccountBranches } from '../../channel/channel-health.repository.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { conversationAccessOf, findConversationInScope } from '../conversation-scope.js';
import { enqueueNotificationPush } from '../notifications/notifications.repository.js';

/** Candidates examined per suggestion request, by name then id. */
const CANDIDATES = 50;
const notAllowed = () => new AppException(422, CHAT_NOTE_ERROR_CODES.MENTION_NOT_ALLOWED);
const likeEscaped = (q: string) => q.replace(/[\\%_]/g, (c) => `\\${c}`);

interface Target {
  readonly id: string;
}
type Staff = { userId: string; name: string };

/** Active staff with a role chain-wide or at a branch of the conversation's account list. */
function eligibleStaffSql(conversationId: string, where: SQL): SQL {
  const account = sql`(SELECT c.channel_account_id FROM conversations c
    WHERE c.id = ${conversationId}::uuid)`;
  return sql`SELECT u.id::text AS "userId", u.full_name AS "name" FROM users u
    WHERE u.status = 'active' AND ${where} AND ${staffAtAccountBranches(sql`u.id`, account)}
    ORDER BY u.full_name, u.id LIMIT ${CANDIDATES}`;
}

/** Whether `userId`'s own permissions see the conversation (a 403/404 of the scope = no). */
async function seesConversation(tx: Tx, userId: string, conversationId: string) {
  const loaded = await loadEffectivePermissions(tx, userId);
  if (loaded === undefined) return false;
  try {
    await findConversationInScope(
      tx,
      conversationAccessOf(loaded.effective, userId),
      conversationId,
    );
    return true;
  } catch (error) {
    if (error instanceof AppException && [403, 404].includes(error.getStatus())) return false;
    throw error;
  }
}

/** Up to 20 staff who may be mentioned, the caller excluded; `q` matches the name literally. */
export async function listMentionable(
  tx: Tx,
  target: Target,
  callerId: string,
  q: string | undefined,
): Promise<Staff[]> {
  const name = q ? sql`u.full_name ILIKE '%' || ${likeEscaped(q)} || '%'` : sql`true`;
  const where = sql`u.id <> ${callerId}::uuid AND ${name}`;
  const { rows } = await tx.execute<Staff>(eligibleStaffSql(target.id, where));
  const found: Staff[] = [];
  for (const row of rows) {
    if (found.length === MENTIONABLE_MAX) break;
    if (await seesConversation(tx, row.userId, target.id)) found.push(row);
  }
  return found;
}

/** Checks every id again, stores the mentions and notifies everyone but the author (one row per
 * note and user: dedupe_key). Returns who was notified. Any refused id: 422, nothing kept. */
export async function saveMentions(
  tx: Tx,
  target: Target,
  input: { readonly noteId: string; readonly authorUserId: string; readonly userIds: string[] },
): Promise<string[]> {
  const { noteId, authorUserId, userIds } = input;
  if (userIds.length === 0) return [];
  const listed = sql.join(
    userIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const { rows } = await tx.execute<Staff>(eligibleStaffSql(target.id, sql`u.id IN (${listed})`));
  if (rows.length !== userIds.length) throw notAllowed();
  for (const userId of userIds) {
    if (!(await seesConversation(tx, userId, target.id))) throw notAllowed();
  }
  await tx.execute(sql`INSERT INTO internal_note_mentions (tenant_id, note_id, user_id)
    SELECT current_setting('app.tenant_id')::uuid, ${noteId}::uuid, m.id
    FROM unnest(ARRAY[${listed}]) AS m(id)`);
  const notified: string[] = [];
  for (const userId of userIds.filter((id) => id !== authorUserId.toLowerCase())) {
    // S3-15e1 (US-PUSH-03; brainstorm §3.7; invariants 1, 2): enqueue only a new row.
    const id = uuidv7();
    const inserted = await tx.execute(sql`INSERT INTO notifications (id, tenant_id, user_id, kind,
        conversation_id, ref_id, dedupe_key)
      VALUES (${id}, current_setting('app.tenant_id')::uuid, ${userId}::uuid, 'mention',
        ${target.id}::uuid, ${noteId}::uuid, ${`mention:${noteId}`})
      ON CONFLICT (tenant_id, user_id, dedupe_key) DO NOTHING`);
    if (inserted.rowCount === 1) {
      await enqueueNotificationPush(tx, id);
      notified.push(userId);
    }
  }
  return notified;
}
