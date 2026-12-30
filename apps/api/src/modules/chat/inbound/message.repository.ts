import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import {
  matchesOptOutKeyword,
  mediaRefSchema,
  type InboundMessage,
  type MessageOrigin,
} from '@spamkt/shared';
import { enqueue } from '../../../platform/queue/index.js';
import {
  MESSAGE_RECEIVED_EVENT,
  MESSAGE_STATUS_CHANGED_EVENT,
  writeChatEvent,
} from '../chat-events.js';
import type { Tx } from '../../../platform/db/index.js';
import type { contentKindOf } from './conversation-state.js';

export async function claimProviderKey(
  tx: Tx,
  accountId: string,
  zaloMsgId: string,
  target: { id: string; sentAt: string },
): Promise<{ claimed: true; pendingRecallAt: string | null } | { claimed: false }> {
  const inserted = await tx.execute<{ id: string }>(sql`
    INSERT INTO message_keys (id, tenant_id, channel_account_id, kind, conversation_id, key, message_id, message_sent_at)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${accountId}, 'zalo_msg_id', NULL,
      ${zaloMsgId}, ${target.id}, ${target.sentAt})
    ON CONFLICT ON CONSTRAINT message_keys_key DO NOTHING RETURNING id
  `);
  if (inserted.rows.length) return { claimed: true, pendingRecallAt: null };
  const claimed = await tx.execute<{ pendingRecallAt: string }>(sql`
    UPDATE message_keys SET message_id = ${target.id}, message_sent_at = ${target.sentAt}, updated_at = now()
    WHERE channel_account_id = ${accountId} AND kind = 'zalo_msg_id' AND conversation_id IS NULL
      AND key = ${zaloMsgId} AND message_id IS NULL
    RETURNING pending_recall_at AS "pendingRecallAt"
  `);
  return claimed.rows[0]
    ? { claimed: true, pendingRecallAt: claimed.rows[0].pendingRecallAt }
    : { claimed: false };
}

type MessageRow = Pick<
  InboundMessage,
  | 'direction'
  | 'origin'
  | 'msgType'
  | 'text'
  | 'quoteMsgId'
  | 'senderUid'
  | 'senderName'
  | 'cliMsgId'
  | 'receivedAt'
  | 'tenantId'
  | 'attachment'
  | 'delivery'
> & {
  id: string;
  sentAt: string;
  conversationId: string;
  channelAccountId: string;
  contentKind: ReturnType<typeof contentKindOf>;
  /** Only for `link` (linkUrlOf), else null. */
  linkUrl: string | null;
  /** Null only for an own message known by its `cliMsgId` alone. */
  zaloMsgId: string | null;
  providerTs: string | null;
  recalledAt: string | null;
};
const MEDIA_KINDS = new Set<MessageRow['contentKind']>([
  'photo',
  'video',
  'file',
  'voice',
  'sticker',
]);
export async function insertMessage(tx: Tx, row: MessageRow): Promise<void> {
  await tx.execute(sql`
    INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id, direction,
      origin, msg_type, content_kind, text, quote_msg_id, sender_uid, sender_name, zalo_msg_id,
      cli_msg_id, provider_ts, received_at, recalled_at, link_url)
    VALUES (${row.id}, current_setting('app.tenant_id')::uuid, ${row.sentAt}, ${row.conversationId},
      ${row.channelAccountId}, ${row.direction}, ${row.origin}, ${row.msgType}, ${row.contentKind},
      ${row.text}, ${row.quoteMsgId}, ${row.senderUid}, ${row.senderName}, ${row.zaloMsgId},
      ${row.cliMsgId}, ${row.providerTs}, ${row.receivedAt}, ${row.recalledAt}, ${row.linkUrl})
  `);
  // Keep the recalled row for durable dedupe, without notifying or fetching its content.
  if (row.recalledAt !== null) return;
  await writeChatEvent(tx, MESSAGE_RECEIVED_EVENT, {
    conversationId: row.conversationId,
    messageId: row.id,
    sentAt: row.sentAt,
    direction: row.direction,
    origin: row.origin,
    contentKind: row.contentKind,
    live: row.delivery === 'live', // S3-15a (brainstorm §3.1)
  });
  // S6-06b (Q-51 1a): a pure pre-filter, no I/O; the job re-reads and re-checks under RLS.
  const optOut =
    row.origin === 'customer' &&
    row.direction === 'inbound' &&
    row.contentKind === 'text' &&
    row.text !== null &&
    matchesOptOutKeyword(row.text);
  if (optOut)
    await enqueue(
      tx,
      {
        tenantId: row.tenantId,
        type: 'customer.opt_out_detect',
        version: 1,
        data: {
          messageId: row.id,
          conversationId: row.conversationId,
          sentAt: new Date(row.sentAt).toISOString(),
        },
      },
      undefined,
      { jobId: uuidv5(`${row.id}/opt-out-detect`, uuidv5.URL) },
    );
  // Only downloadable media get an attachment row: a link's address is message content (link_url).
  // A sticker with a resolved image URL (gateway getStickersDetail, WSM S14-14) is downloadable;
  // without one it renders from contentKind and keeps no failed placeholder row.
  if (!row.attachment || !MEDIA_KINDS.has(row.contentKind)) return;
  const media = mediaRefSchema.safeParse({
    tenantId: row.tenantId,
    channelAccountId: row.channelAccountId,
    externalEventId: row.zaloMsgId ?? row.id,
    href: row.attachment.href,
  });
  if (row.contentKind === 'sticker' && !media.success) return;
  await tx.execute(sql`INSERT INTO attachments
    (id, tenant_id, message_id, message_sent_at, position, kind, status, source_url, error_code)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${row.id}, ${row.sentAt}, 0,
      ${row.contentKind}, ${media.success ? 'pending' : 'failed'}, ${media.success ? media.data.href : null},
      ${media.success ? null : 'invalid_source'})`);
  if (media.success)
    await enqueue(tx, {
      tenantId: row.tenantId,
      type: 'media.download',
      version: 1,
      data: { messageId: row.id },
    });
}

export type MessageTarget = { id: string; sentAt: string };
export async function findByKey(
  tx: Tx,
  accountId: string,
  kind: string,
  key: string,
  conversationId: string | null,
): Promise<{ messageId: string; sentAt: string } | { placeholder: true } | null> {
  const result = await tx.execute<{ messageId: string | null; sentAt: string }>(sql`
    SELECT message_id AS "messageId", message_sent_at::text AS "sentAt" FROM message_keys
    WHERE channel_account_id = ${accountId} AND kind = ${kind} AND key = ${key}
      AND conversation_id IS NOT DISTINCT FROM ${conversationId}::uuid
  `);
  const row = result.rows[0];
  return row
    ? row.messageId === null
      ? { placeholder: true as const }
      : { messageId: row.messageId, sentAt: row.sentAt }
    : null;
}
export async function findMessage(tx: Tx, target: MessageTarget) {
  const result = await tx.execute<
    MessageTarget & {
      conversationId: string;
      origin: MessageOrigin;
      sendStatus: string | null;
      zaloMsgId: string | null;
      cliMsgId: string | null;
      mergedIntoId: string | null;
      providerTs: string | null;
      recalledAt: string | null;
      text: string | null;
    }
  >(sql`
    SELECT id, text, sent_at::text AS "sentAt", conversation_id AS "conversationId", origin,
      send_status AS "sendStatus", zalo_msg_id AS "zaloMsgId", cli_msg_id AS "cliMsgId",
      merged_into_id AS "mergedIntoId", provider_ts::text AS "providerTs", recalled_at::text AS "recalledAt"
    FROM messages WHERE id = ${target.id} AND sent_at = ${target.sentAt}
  `);
  return result.rows[0]!;
}
export async function setProviderIds(
  tx: Tx,
  target: MessageTarget,
  ids: {
    zaloMsgId: string | null;
    cliMsgId: string | null;
    providerTs: string | null;
  },
) {
  const updated = await tx.execute<{ id: string }>(sql`
    UPDATE messages SET zalo_msg_id = COALESCE(zalo_msg_id, ${ids.zaloMsgId}),
      cli_msg_id = COALESCE(cli_msg_id, ${ids.cliMsgId}), provider_ts = COALESCE(provider_ts, ${ids.providerTs}::timestamptz), updated_at = now()
    WHERE id = ${target.id} AND sent_at = ${target.sentAt}
      AND (zalo_msg_id IS NULL OR ${ids.zaloMsgId}::text IS NULL OR zalo_msg_id = ${ids.zaloMsgId})
      AND (cli_msg_id IS NULL OR ${ids.cliMsgId}::text IS NULL OR cli_msg_id = ${ids.cliMsgId})
    RETURNING id
  `);
  return updated.rows.length ? ('updated' as const) : ('conflict' as const);
}
/** An outbound message of the conversation with this client id, whoever holds its key. */
export async function hasOwnMessage(tx: Tx, conversationId: string, cliMsgId: string) {
  const result = await tx.execute(sql`SELECT 1 FROM messages
    WHERE conversation_id = ${conversationId} AND cli_msg_id = ${cliMsgId}
      AND direction = 'outbound' LIMIT 1`);
  return result.rows.length > 0;
}
export async function claimCliKey(
  tx: Tx,
  accountId: string,
  conversationId: string,
  cliMsgId: string,
  target: MessageTarget,
) {
  const result = await tx.execute<{ id: string }>(sql`
    INSERT INTO message_keys (id, tenant_id, channel_account_id, kind, conversation_id, key, message_id, message_sent_at)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${accountId}, 'cli_msg_id', ${conversationId}, ${cliMsgId}, ${target.id}, ${target.sentAt})
    ON CONFLICT ON CONSTRAINT message_keys_key DO NOTHING RETURNING id
  `);
  return result.rows.length > 0;
}
export async function pointKeys(tx: Tx, from: MessageTarget, to: MessageTarget) {
  await tx.execute(sql`UPDATE message_keys SET message_id = ${to.id}, message_sent_at = ${to.sentAt}, updated_at = now()
    WHERE message_id = ${from.id} AND message_sent_at = ${from.sentAt}`);
}
/** `queued` / `unknown` -> `sent` (result or echo); a real change writes message.status_changed.
 * send_error and send_sdk_code are cleared (the event says `error: null`; an in-flight or unknown
 * code is over). */
export async function setSendStatus(tx: Tx, target: MessageTarget, status: 'sent') {
  const { rows } = await tx.execute<{ conversationId: string; sentAt: string }>(sql`UPDATE messages
    SET send_status = ${status}, send_error = NULL, send_sdk_code = NULL, updated_at = now()
    WHERE id = ${target.id} AND sent_at = ${target.sentAt} AND send_status IN ('queued', 'unknown')
    RETURNING conversation_id AS "conversationId",
      to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "sentAt"`);
  const event = rows[0] && { ...rows[0], messageId: target.id, status, error: null };
  if (event) await writeChatEvent(tx, MESSAGE_STATUS_CHANGED_EVENT, event);
}
