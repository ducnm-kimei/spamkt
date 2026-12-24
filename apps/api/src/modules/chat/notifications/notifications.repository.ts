// S3-07c; US-INB-12; permissions.md §7.1 item 2g; erd.md decision 24; CLAUDE.md invariants 1, 2, 7.
// The caller's own notifications, inside the caller's withTenant (RLS). The conversation of a row
// is re-scoped at read time in SQL: a LEFT JOIN through conversationScopeWhere of the permissions
// NOW (no access: the join is false), so a row the caller no longer sees keeps only its kind and
// time. Names are raw here (the service masks them unless phoneFull). The read marker is the only
// column written (grant: read_at, updated_at).
import { CAMPAIGN_PUSH_KINDS, type Scope, UNREAD_COUNT_CAP } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { enqueue } from '../../../platform/queue/index.js';
import { type ConversationAccess, conversationScopeWhere } from '../conversation-scope.js';
import { encodeInboxCursor, type InboxCursor } from '../inbox-cursor.js';
import { groupNameSql, phoneFullSql } from '../inbox.repository.js';

export type NotificationRow = {
  readonly id: string;
  readonly kind: 'mention' | 'assigned' | 'queue' | 'sla';
  readonly createdAt: string;
  readonly readAt: string | null;
  readonly conversationId: string | null;
  readonly name: string | null;
  readonly noteId: string | null;
  readonly campaignId: string | null;
  readonly phoneFull: boolean;
};

const ms = (column: string) =>
  sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

/** Newest first, keyset on (created_at, id) with microseconds. `access` undefined: no chat.view
 * nor chat.queue, every row without conversation. */
export async function listNotifications(
  tx: Tx,
  userId: string,
  access: ConversationAccess | undefined,
  phone: Scope | undefined,
  campaignView: SQL,
  { after, limit }: { after: InboxCursor | undefined; limit: number },
): Promise<{ rows: NotificationRow[]; nextCursor: string | null }> {
  // `conversations` and `customers` are not aliased: the scope predicates name their columns.
  const visible = access === undefined ? sql`false` : conversationScopeWhere(access);
  const phoneFull = access === undefined ? sql`false` : phoneFullSql(access, phone);
  const page =
    after === undefined
      ? sql`true`
      : sql`(n.created_at, n.id) < (${after.at}::timestamptz, ${after.id}::uuid)`;
  const { rows } = await tx.execute<NotificationRow & { cursorAt: string }>(sql`SELECT
      n.id::text AS "id", n.kind AS "kind", ${ms('n.created_at')} AS "createdAt",
      ${ms('n.read_at')} AS "readAt", conversations.id::text AS "conversationId",
      CASE WHEN conversations.thread_type = 'group' THEN ${groupNameSql}
        ELSE customers.display_name END AS "name",
      CASE WHEN n.kind = 'mention' AND conversations.id IS NOT NULL THEN n.ref_id::text
        END AS "noteId",
      CASE WHEN n.kind IN (${sql.join(
        CAMPAIGN_PUSH_KINDS.map((kind) => sql`${kind}`),
        sql`, `,
      )}) AND campaigns.id IS NOT NULL THEN campaigns.id::text END AS "campaignId",
      CASE WHEN conversations.id IS NULL THEN false ELSE ${phoneFull} END AS "phoneFull",
      to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
    FROM notifications n
    LEFT JOIN conversations ON conversations.tenant_id = n.tenant_id
      AND conversations.id = n.conversation_id AND ${visible}
    LEFT JOIN customers ON customers.tenant_id = conversations.tenant_id
      AND customers.id = conversations.customer_id
    LEFT JOIN campaigns ON campaigns.tenant_id = n.tenant_id AND campaigns.id = n.ref_id
      AND n.kind IN (${sql.join(
        CAMPAIGN_PUSH_KINDS.map((kind) => sql`${kind}`),
        sql`, `,
      )}) AND ${campaignView}
    WHERE n.user_id = ${userId}::uuid AND ${page}
    ORDER BY n.created_at DESC, n.id DESC LIMIT ${limit + 1}`);
  const more = rows.length > limit;
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return {
    rows: shown, // cursorAt rides along unused
    nextCursor: more && last !== undefined ? encodeInboxCursor(last.cursorAt, last.id) : null,
  };
}

/** The caller's unread rows, capped at UNREAD_COUNT_CAP (the bell shows "99+"). */
export async function countUnread(tx: Tx, userId: string): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS "n" FROM (
    SELECT 1 FROM notifications WHERE user_id = ${userId}::uuid AND read_at IS NULL
    LIMIT ${UNREAD_COUNT_CAP}) q`);
  return Number(rows[0]!.n);
}

/** Marks the caller's unread rows read (all, or those of `ids`; any other id is ignored). */
export async function markNotificationsRead(
  tx: Tx,
  userId: string,
  ids: readonly string[] | 'all',
): Promise<number> {
  const only =
    ids === 'all'
      ? sql`true`
      : sql`id = ANY(ARRAY[${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}])`;
  const result = await tx.execute(sql`UPDATE notifications SET read_at = now(), updated_at = now()
    WHERE user_id = ${userId}::uuid AND read_at IS NULL AND ${only}`);
  return result.rowCount ?? 0;
}

// S3-15e1 (US-PUSH-03; brainstorm §3.7–8; invariants 1, 2, 7): call immediately after a
// successful notification insert (rowCount === 1), in that same transaction. S3-16
// uses this for sla too. The tenant comes only from this transaction; outbox WITH CHECK applies.
export async function enqueueNotificationPush(tx: Tx, notificationId: string): Promise<void> {
  const { rows } = await tx.execute<{ t: string | null }>(
    sql`SELECT current_setting('app.tenant_id', true) AS t`,
  );
  const tenantId = rows[0]?.t;
  if (!tenantId) throw new Error('NOTIFICATION_PUSH_TENANT_REQUIRED');
  await enqueue(tx, { tenantId, type: 'push.notify', version: 1, data: { notificationId } });
}
