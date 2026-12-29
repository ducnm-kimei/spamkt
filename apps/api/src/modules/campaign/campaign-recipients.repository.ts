// S6-08d; CLAUDE.md invariants 1, 2, 7. Read-only recipients and history of one campaign inside
// the caller's withTenant. Name and phone only inside customer.view (phone always masked),
// conversation id only inside chat.view/chat.queue; otherwise null.
import {
  type CampaignHistoryDto,
  type CampaignRecipientDto,
  type CampaignReplyDto,
  customerListName,
  maskPhone,
  maskPhonesInText,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { nameOf } from '../chat/content-mask.js';
import { type ConversationAccess, conversationScopeWhere } from '../chat/conversation-scope.js';
import { encodeInboxCursor } from '../chat/inbox-cursor.js';
import { type CustomerAccess, customerScopeWhere } from '../customer/customer-scope.js';
import { recipientUnknownSql } from './campaign-unknown.js';

const iso = (col: string) =>
  sql.raw(`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

type RecipientRow = Required<Omit<CampaignRecipientDto, 'name' | 'phone' | 'shortId'>> & {
  nickname: string | null;
  fullName: string | null;
  displayName: string | null;
  customerCode: string | null;
  phone: string | null;
  cursorAt: string;
};

const UNKNOWN = recipientUnknownSql('campaign_recipients');
/** `unknown` is a view status: stored `sent` rows split by the result of their message. */
const statusFilter = (status: string | undefined): SQL => {
  if (status === undefined) return sql``;
  if (status === 'unknown') return sql`AND campaign_recipients.status = 'sent' AND ${UNKNOWN}`;
  if (status === 'sent') return sql`AND campaign_recipients.status = 'sent' AND NOT ${UNKNOWN}`;
  return sql`AND campaign_recipients.status = ${status}`;
};

export async function listRecipients(
  tx: Tx,
  campaignId: string,
  customerAccess: CustomerAccess | undefined,
  conversationAccess: ConversationAccess | undefined,
  f: {
    status?: string | undefined;
    reason?: string | undefined;
    step?: number | undefined;
    enrollmentId?: string | undefined;
  },
  limit: number,
  after: { at: string; id: string } | undefined,
) {
  const seen: SQL = customerAccess === undefined ? sql`false` : customerScopeWhere(customerAccess);
  const chat: SQL =
    conversationAccess === undefined ? sql`false` : conversationScopeWhere(conversationAccess);
  const status = statusFilter(f.status);
  const reason =
    f.reason === undefined ? sql`` : sql`AND campaign_recipients.reason_code = ${f.reason}`;
  const step = f.step === undefined ? sql`` : sql`AND campaign_recipients.step_no = ${f.step}`;
  const enrollment =
    f.enrollmentId === undefined
      ? sql``
      : sql`AND campaign_recipients.enrollment_id = ${f.enrollmentId}::uuid`;
  const cursor =
    after === undefined
      ? sql``
      : sql`AND (campaign_recipients.created_at, campaign_recipients.id)
          < (${after.at}::timestamptz, ${after.id}::uuid)`;
  const { rows } = await tx.execute<RecipientRow>(sql`
    SELECT campaign_recipients.id::text AS id, campaign_recipients.customer_id::text AS "customerId",
      CASE WHEN ${seen} THEN customers.nickname END AS nickname,
      CASE WHEN ${seen} THEN customers.full_name END AS "fullName",
      CASE WHEN ${seen} THEN customers.display_name END AS "displayName",
      CASE WHEN ${seen} THEN customers.customer_code END AS "customerCode",
      CASE WHEN ${seen} THEN (SELECT i.value FROM customer_identities i
        WHERE i.tenant_id = customers.tenant_id AND i.customer_id = customers.id
          AND i.kind = 'phone' ORDER BY i.created_at, i.id LIMIT 1) END AS phone,
      CASE WHEN EXISTS (SELECT 1 FROM conversations
        WHERE conversations.tenant_id = campaign_recipients.tenant_id
          AND conversations.id = campaign_recipients.conversation_id AND ${chat})
        THEN campaign_recipients.conversation_id::text END AS "conversationId",
      CASE WHEN ${UNKNOWN} THEN 'unknown' ELSE campaign_recipients.status END AS status,
      campaign_recipients.reason_code AS "reasonCode",
      ${iso('campaign_recipients.queued_at')} AS "queuedAt",
      ${iso('campaign_recipients.decided_at')} AS "decidedAt",
      campaign_recipients.enrollment_id::text AS "enrollmentId",
      campaign_recipients.step_no AS "stepNo",
      CASE WHEN ${seen} THEN ${iso('campaign_recipients.due_at')} END AS "dueAt",
      ${iso('campaign_recipients.replied_at')} AS "repliedAt",
      to_char(campaign_recipients.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        AS "cursorAt"
    FROM campaign_recipients
    JOIN customers ON customers.tenant_id = campaign_recipients.tenant_id
      AND customers.id = campaign_recipients.customer_id
    WHERE campaign_recipients.campaign_id = ${campaignId}::uuid
      ${status} ${reason} ${step} ${enrollment} ${cursor}
    ORDER BY campaign_recipients.created_at DESC, campaign_recipients.id DESC
    LIMIT ${limit + 1}`);
  const head = rows.slice(0, limit);
  const last = head.at(-1);
  return {
    items: head.map((r): CampaignRecipientDto => ({
      id: r.id,
      customerId: r.customerId,
      shortId: r.customerId.slice(0, 4),
      name: customerListName(r, maskPhonesInText).label,
      phone: r.phone === null ? null : maskPhone(r.phone),
      conversationId: r.conversationId,
      status: r.status,
      reasonCode: r.reasonCode,
      queuedAt: r.queuedAt,
      decidedAt: r.decidedAt,
      enrollmentId: r.enrollmentId,
      stepNo: r.stepNo,
      dueAt: r.dueAt,
      repliedAt: r.repliedAt,
    })),
    nextCursor:
      rows.length > limit && last !== undefined ? encodeInboxCursor(last.cursorAt, last.id) : null,
  };
}

const REPLY_PREVIEW_CHARS = 300;
const previewOf = (text: string | null) =>
  text === null ? null : Array.from(text).slice(0, REPLY_PREVIEW_CHARS).join('');

type ReplyRow = Omit<CampaignReplyDto, 'shortId' | 'name'> & {
  customerId: string;
  nickname: string | null;
  fullName: string | null;
  displayName: string | null;
  customerCode: string | null;
  cursorAt: string;
};

/** Recipients who replied, newest reply first. The message is the one attribution stamped
 * (`replied_at` is its `sent_at`); it is read only for a conversation in the caller's chat scope. */
export async function listReplies(
  tx: Tx,
  campaignId: string,
  customerAccess: CustomerAccess | undefined,
  conversationAccess: ConversationAccess | undefined,
  limit: number,
  after: { at: string; id: string } | undefined,
) {
  const seen: SQL = customerAccess === undefined ? sql`false` : customerScopeWhere(customerAccess);
  const chat: SQL =
    conversationAccess === undefined ? sql`false` : conversationScopeWhere(conversationAccess);
  const cursor =
    after === undefined
      ? sql``
      : sql`AND (campaign_recipients.replied_at, campaign_recipients.id)
          < (${after.at}::timestamptz, ${after.id}::uuid)`;
  const { rows } = await tx.execute<ReplyRow & Record<string, unknown>>(sql`
    SELECT campaign_recipients.id::text AS id, campaign_recipients.customer_id::text AS "customerId",
      CASE WHEN ${seen} THEN customers.nickname END AS nickname,
      CASE WHEN ${seen} THEN customers.full_name END AS "fullName",
      CASE WHEN ${seen} THEN customers.display_name END AS "displayName",
      CASE WHEN ${seen} THEN customers.customer_code END AS "customerCode",
      CASE WHEN ${seen} THEN (SELECT i.value FROM customer_identities i
        WHERE i.tenant_id = customers.tenant_id AND i.customer_id = customers.id
          AND i.kind = 'phone' ORDER BY i.created_at, i.id LIMIT 1) END AS phone,
      campaign_recipients.step_no AS "stepNo",
      ${iso('campaign_recipients.replied_at')} AS "repliedAt",
      chat.id::text AS "conversationId", reply.id::text AS "messageId",
      reply.content_kind AS "contentKind",
      CASE WHEN reply.recalled_at IS NULL THEN reply.text END AS text,
      (reply.recalled_at IS NOT NULL) AS recalled,
      to_char(campaign_recipients.replied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        AS "cursorAt"
    FROM campaign_recipients
    JOIN customers ON customers.tenant_id = campaign_recipients.tenant_id
      AND customers.id = campaign_recipients.customer_id
    LEFT JOIN LATERAL (SELECT conversations.id FROM conversations
      WHERE conversations.tenant_id = campaign_recipients.tenant_id
        AND conversations.id = campaign_recipients.conversation_id AND ${chat}) chat ON true
    LEFT JOIN LATERAL (SELECT m.id, m.content_kind, m.text, m.recalled_at FROM messages m
      WHERE m.tenant_id = campaign_recipients.tenant_id AND m.conversation_id = chat.id
        AND m.sent_at = campaign_recipients.replied_at AND m.direction = 'inbound'
        AND m.origin = 'customer' AND m.merged_into_id IS NULL
      ORDER BY (m.recalled_at IS NOT NULL), m.id LIMIT 1) reply ON true
    WHERE campaign_recipients.campaign_id = ${campaignId}::uuid
      AND campaign_recipients.status = 'sent' AND campaign_recipients.replied_at IS NOT NULL
      ${cursor}
    ORDER BY campaign_recipients.replied_at DESC, campaign_recipients.id DESC
    LIMIT ${limit + 1}`);
  const head = rows.slice(0, limit);
  const last = head.at(-1);
  return {
    items: head.map((r): CampaignReplyDto => ({
      id: r.id,
      shortId: r.customerId.slice(0, 4),
      name: customerListName(r, maskPhonesInText).label,
      phone: r.phone === null ? null : maskPhone(r.phone),
      stepNo: r.stepNo,
      repliedAt: r.repliedAt,
      conversationId: r.conversationId,
      messageId: r.messageId,
      contentKind: r.contentKind,
      // Always masked here, whatever the caller's phone scope: the thread itself unmasks (audited).
      // Masked first, then cut: a cut number would no longer be recognised.
      // Cut by code points, so an emoji is never split.
      text: previewOf(nameOf(r.text, false)),
      recalled: r.recalled === true,
    })),
    nextCursor:
      rows.length > limit && last !== undefined ? encodeInboxCursor(last.cursorAt, last.id) : null,
  };
}

/** Status transitions oldest first; only the five public fields (never a rejection reason). */
export async function listHistory(tx: Tx, campaignId: string): Promise<CampaignHistoryDto[]> {
  const { rows } = await tx.execute<CampaignHistoryDto & Record<string, unknown>>(sql`
    SELECT h.from_status AS "fromStatus", h.to_status AS "toStatus",
      h.actor_user_id::text AS "actorUserId", h.reason_code AS "reasonCode",
      ${iso('h.created_at')} AS "createdAt"
    FROM campaign_status_history h WHERE h.campaign_id = ${campaignId}::uuid
    ORDER BY h.created_at, h.id LIMIT 500`);
  return rows.map((r) => ({
    fromStatus: r.fromStatus,
    toStatus: r.toStatus,
    actorUserId: r.actorUserId,
    reasonCode: r.reasonCode,
    createdAt: r.createdAt,
  }));
}
