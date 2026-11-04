import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { InboundMessage } from '@spamkt/shared';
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
> & {
  id: string;
  sentAt: string;
  conversationId: string;
  channelAccountId: string;
  contentKind: ReturnType<typeof contentKindOf>;
  zaloMsgId: string;
  providerTs: string | null;
  recalledAt: string | null;
};
export async function insertMessage(tx: Tx, row: MessageRow): Promise<void> {
  await tx.execute(sql`
    INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id, direction,
      origin, msg_type, content_kind, text, quote_msg_id, sender_uid, sender_name, zalo_msg_id,
      cli_msg_id, provider_ts, received_at, recalled_at)
    VALUES (${row.id}, current_setting('app.tenant_id')::uuid, ${row.sentAt}, ${row.conversationId},
      ${row.channelAccountId}, ${row.direction}, ${row.origin}, ${row.msgType}, ${row.contentKind},
      ${row.text}, ${row.quoteMsgId}, ${row.senderUid}, ${row.senderName}, ${row.zaloMsgId},
      ${row.cliMsgId}, ${row.providerTs}, ${row.receivedAt}, ${row.recalledAt})
  `);
}
