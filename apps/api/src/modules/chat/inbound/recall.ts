import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { IngestHandlers } from '../../channel/inbound/ingest.js';
import { findByKey, findMessage } from './message.repository.js';
import { clearPreviewIfLast } from './thread.repository.js';

export const recallHandler: NonNullable<IngestHandlers['recall']> = async (tx, account, event) => {
  const at = event.ts ?? event.receivedAt;
  const key = await findByKey(tx, account.id, 'zalo_msg_id', event.recalledMsgId, null);
  if (key && 'messageId' in key) {
    const target = { id: key.messageId, sentAt: key.sentAt };
    const message = await findMessage(tx, target);
    await tx.execute(sql`UPDATE messages SET recalled_at = ${at}, updated_at = now()
      WHERE id = ${target.id} AND sent_at = ${target.sentAt} AND recalled_at IS NULL`);
    await clearPreviewIfLast(tx, message.conversationId, message.id);
  } else if (!key) {
    await tx.execute(sql`
      INSERT INTO message_keys (id, tenant_id, channel_account_id, kind, key, message_id, message_sent_at, pending_recall_at)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${account.id}, 'zalo_msg_id', ${event.recalledMsgId}, NULL, NULL, ${at})
      ON CONFLICT ON CONSTRAINT message_keys_key DO NOTHING
    `);
  }
};
