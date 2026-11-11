// S3-13c; US-CUS-07; brainstorm §3.4, §6.6-6.7; invariants 1, 2, 7. Conversation days and
// internal notes of the lineage's conversations, each conversation filtered by the inbox's own
// predicate (conversationScopeWhere) with the chat.view scope only, read in the core's
// transaction (spa_app, RLS). Owner decision (PR #662): chat.queue alone opens neither kind, the
// preview included (the inbox answers 403 on notes and the message page without chat.view);
// without chat.view these kinds are not queried. The conversations table keeps its name:
// CONVERSATION_VIEW names its columns. Text always phone-masked; a recalled or non-text last
// message has no preview.
import { ApiProperty, type ApiPropertyOptions } from '@nestjs/swagger';
import type { ConversationDayItem, EffectivePermissions, InternalNoteItem } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { cutOf, nameOf as maskedOf } from '../../chat/content-mask.js';
import { type ConversationAccess, conversationScopeWhere } from '../../chat/conversation-scope.js';
import { scopeIn } from '../customer.service.js';
import { itemAt, TimelineActorDto, type TimelineSource } from './timeline-source.js';

const nameOf = cutOf(200);
const bodyOf = cutOf(4000);
const PREVIEW_MAX = 200;
/**
 * A day preview: the phones of the whole text masked first, then cut to 200 code points. The
 * query reads the whole text (at most 20000 code points): a cut before masking can leave a phone
 * fragment too short to be recognised, so its digits would show.
 */
export const dayPreviewOf = (text: string | null): string | null => {
  const masked = maskedOf(text, false);
  return masked === null ? null : [...masked].slice(0, PREVIEW_MAX).join('');
};
const AT = (col: string) =>
  sql.raw(`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);
const TENANT = sql`current_setting('app.tenant_id')::uuid`;

/** The chat.view access (no queue reach), without a 403: undefined without chat.view. */
function chatAccess(
  effective: EffectivePermissions,
  userId: string,
): ConversationAccess | undefined {
  const view = scopeIn(effective, 'chat.view');
  return view && { userId, view, queue: undefined };
}
const visible = (effective: EffectivePermissions) => chatAccess(effective, '') !== undefined;

type DayRow = {
  conversationId: string;
  day: string;
  key: string;
  n: number;
  firstAt: string;
  lastAt: string;
  branchId: string;
  branchName: string;
  preview: string | null;
};

export const conversationDaySource: TimelineSource = {
  kind: 'conversation_day',
  visible,
  async fetch(ctx) {
    const access = chatAccess(ctx.effective, ctx.userId);
    if (access === undefined) return [];
    const key = sql`(d.conversation_id::text || ':' || to_char(d.day, 'YYYY-MM-DD'))`;
    // A group with last_at <= the cursor holds messages of days up to the cursor's day only.
    const bound =
      ctx.cursorAt === undefined
        ? sql`true`
        : sql`m.sent_at < ((date_trunc('day', ${ctx.cursorAt}::timestamptz
            AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '1 day') AT TIME ZONE 'Asia/Ho_Chi_Minh')`;
    const { rows } = await ctx.tx.execute<DayRow>(sql`WITH conv AS (
        SELECT conversations.id, conversations.branch_id FROM conversations
        WHERE conversations.customer_id = ANY(${ctx.lineage})
          AND conversations.thread_type = 'user' AND ${conversationScopeWhere(access)}
      ), days AS (
        SELECT m.conversation_id, (m.sent_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS day,
          count(*)::int AS n, min(m.sent_at) AS first_at, max(m.sent_at) AS last_at
        FROM messages m JOIN conv ON conv.id = m.conversation_id
        WHERE m.tenant_id = ${TENANT} AND m.merged_into_id IS NULL AND ${bound}
        GROUP BY 1, 2
      ), paged AS (
        SELECT d.conversation_id, d.day, d.n, d.first_at, d.last_at, ${key} AS day_key
        FROM days d
        WHERE ${ctx.olderThan(sql`d.last_at`, key)}
        ORDER BY d.last_at DESC, ${key} COLLATE "C" DESC LIMIT ${ctx.limit}
      )
      SELECT p.conversation_id::text AS "conversationId", to_char(p.day, 'YYYY-MM-DD') AS "day",
        p.day_key AS "key", p.n, ${AT('p.first_at')} AS "firstAt", ${AT('p.last_at')} AS "lastAt",
        b.id::text AS "branchId", b.name AS "branchName",
        CASE WHEN l.recalled_at IS NULL AND l.content_kind = 'text' THEN l.text END AS "preview"
      FROM paged p
      JOIN conv ON conv.id = p.conversation_id
      JOIN branches b ON b.tenant_id = ${TENANT} AND b.id = conv.branch_id
      LEFT JOIN LATERAL (SELECT m.text, m.recalled_at, m.content_kind FROM messages m
        WHERE m.tenant_id = ${TENANT} AND m.conversation_id = p.conversation_id
          AND m.merged_into_id IS NULL AND m.sent_at = p.last_at
        ORDER BY m.id DESC LIMIT 1) l ON true
      ORDER BY p.last_at DESC, p.day_key COLLATE "C" DESC`);
    return rows.map((r) => ({
      at: r.lastAt,
      kind: 'conversation_day' as const,
      id: r.key,
      item: {
        kind: 'conversation_day' as const,
        id: r.key,
        at: itemAt(r.lastAt),
        conversationId: r.conversationId,
        day: r.day,
        branch: { id: r.branchId, name: nameOf(r.branchName, false)! },
        messageCount: r.n,
        firstAt: itemAt(r.firstAt),
        lastAt: itemAt(r.lastAt),
        preview: dayPreviewOf(r.preview),
      },
    }));
  },
};

type NoteRow = {
  id: string;
  at: string;
  conversationId: string;
  body: string;
  authorId: string;
  authorName: string;
};

export const internalNoteSource: TimelineSource = {
  kind: 'internal_note',
  visible,
  async fetch(ctx) {
    const access = chatAccess(ctx.effective, ctx.userId);
    if (access === undefined) return [];
    const { rows } = await ctx.tx.execute<NoteRow>(sql`SELECT n.id::text AS "id",
        ${AT('n.created_at')} AS "at", n.conversation_id::text AS "conversationId", n.body,
        u.id::text AS "authorId", u.full_name AS "authorName"
      FROM internal_notes n
      JOIN conversations ON conversations.tenant_id = n.tenant_id
        AND conversations.id = n.conversation_id
      JOIN users u ON u.tenant_id = n.tenant_id AND u.id = n.author_user_id
      WHERE conversations.customer_id = ANY(${ctx.lineage}) AND ${conversationScopeWhere(access)}
        AND n.deleted_at IS NULL AND ${ctx.olderThan(sql`n.created_at`, sql`n.id::text`)}
      ORDER BY n.created_at DESC, n.id::text COLLATE "C" DESC LIMIT ${ctx.limit}`);
    return rows.map((r) => ({
      at: r.at,
      kind: 'internal_note' as const,
      id: r.id,
      item: {
        kind: 'internal_note' as const,
        id: r.id,
        at: itemAt(r.at),
        conversationId: r.conversationId,
        author: { id: r.authorId, name: nameOf(r.authorName, false)! },
        body: bodyOf(r.body, false)!,
      },
    }));
  },
};

const MASKED = 'Phones always masked.';
// Inline schema: a named class would register one more OpenAPI component.
const BRANCH_SCHEMA: ApiPropertyOptions = {
  type: 'object',
  required: ['id', 'name'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    name: { type: 'string', maxLength: 200, description: MASKED },
  },
};

export class ConversationDayTimelineItemDto implements ConversationDayItem {
  @ApiProperty({ enum: ['conversation_day'] }) kind!: 'conversation_day';
  @ApiProperty({ maxLength: 64, description: '`<conversationId>:<YYYY-MM-DD>`.' }) id!: string;
  @ApiProperty({ format: 'date-time', description: 'The last message of the day.' }) at!: string;
  @ApiProperty({ format: 'uuid' }) conversationId!: string;
  @ApiProperty({ format: 'date', description: 'Asia/Ho_Chi_Minh day.' }) day!: string;
  @ApiProperty(BRANCH_SCHEMA) branch!: { id: string; name: string };
  @ApiProperty({ type: 'integer', minimum: 1 }) messageCount!: number;
  @ApiProperty({ format: 'date-time' }) firstAt!: string;
  @ApiProperty({ format: 'date-time' }) lastAt!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    maxLength: 220,
    description: `The last message's text; null when not text or recalled. ${MASKED}`,
  })
  preview!: string | null;
}

export class InternalNoteTimelineItemDto implements InternalNoteItem {
  @ApiProperty({ enum: ['internal_note'] }) kind!: 'internal_note';
  @ApiProperty({ format: 'uuid', maxLength: 64 }) id!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
  @ApiProperty({ format: 'uuid' }) conversationId!: string;
  @ApiProperty({ type: TimelineActorDto }) author!: TimelineActorDto;
  @ApiProperty({ maxLength: 4000, description: MASKED }) body!: string;
}
