import { sql } from 'drizzle-orm';
import type { InboundMessage, SendResult } from '@spamkt/shared';
import type { Tx } from '../../../platform/db/index.js';
import {
  lockRecipientOfMessage,
  settleCampaignRecipient,
} from '../../campaign/campaign-outcome.repository.js';
import { createIngestLogger } from '../../channel/inbound/core-consumer.js';
import type { LockedAccount } from '../../channel/inbound/ingest.js';
import { nextConversation, previewOf } from './conversation-state.js';
import {
  claimCliKey,
  claimProviderKey,
  findByKey,
  findMessage,
  pointKeys,
  setProviderIds,
  setSendStatus,
} from './message.repository.js';
import {
  applyConversation,
  clearPreviewIfLast,
  restorePreviewIfLast,
  lockConversationState,
  repointLastMessage,
} from './thread.repository.js';

type Logger = ReturnType<typeof createIngestLogger>;
const defaultLogger = createIngestLogger('info');
export function logEcho(logger: Logger, account: LockedAccount, code: string) {
  logger.warn('ingest.retry', { code, channelAccountId: account.id });
}
class SendRowNotFound extends Error {
  readonly code = 'SEND_ROW_NOT_FOUND';
  constructor() {
    super('SEND_ROW_NOT_FOUND');
  }
}
type Message = Awaited<ReturnType<typeof findMessage>>;
async function mergeProvisional(tx: Tx, provisional: Message, canonical: Message) {
  if (
    provisional.origin !== 'other_device' ||
    provisional.conversationId !== canonical.conversationId
  )
    return false;
  const merged = await tx.execute<{ id: string }>(sql`
    UPDATE messages SET merged_into_id = ${canonical.id}, merged_into_sent_at = ${canonical.sentAt}, updated_at = now()
    WHERE id = ${provisional.id} AND sent_at = ${provisional.sentAt} AND merged_into_id IS NULL AND origin = 'other_device'
    RETURNING id
  `);
  if (!merged.rows.length) return false;
  await pointKeys(tx, provisional, canonical);
  const ids = await setProviderIds(tx, canonical, provisional);
  await repointLastMessage(tx, canonical.conversationId, provisional.id, canonical.id);
  if (provisional.recalledAt !== null) {
    await tx.execute(sql`UPDATE messages SET recalled_at = ${provisional.recalledAt}, updated_at = now()
      WHERE id = ${canonical.id} AND sent_at = ${canonical.sentAt} AND recalled_at IS NULL`);
    await clearPreviewIfLast(tx, canonical.conversationId, canonical.id);
  }
  return ids !== 'conflict';
}
export async function applySentResult(
  tx: Tx,
  account: LockedAccount,
  result: Omit<Extract<SendResult, { status: 'sent' }>, 'sentAt'> & { sentAt: string | null },
  logger: Logger = defaultLogger,
) {
  const key = await findByKey(
    tx,
    account.id,
    'external_message_id',
    result.externalMessageId,
    null,
  );
  if (!key || !('messageId' in key)) throw new SendRowNotFound();
  const canonical = await findMessage(tx, { id: key.messageId, sentAt: key.sentAt });
  // S6-10a: the campaign recipient before the first UPDATE of the message (lock order of
  // campaign-outcome.repository.ts), then settled in this transaction whatever the campaign's
  // status (send result and echo alike; a no-op for a staff message).
  await lockRecipientOfMessage(tx, canonical.id);
  await setSendStatus(tx, canonical, 'sent');
  await settleCampaignRecipient(tx, canonical.id);
  if (result.externalEventId === null && result.cliMsgId === null) return;
  const kind = result.externalEventId ? 'zalo_msg_id' : 'cli_msg_id';
  const providerKey = result.externalEventId ?? result.cliMsgId;
  if (providerKey !== null) {
    const found = await findByKey(
      tx,
      account.id,
      kind,
      providerKey,
      kind === 'cli_msg_id' ? canonical.conversationId : null,
    );
    if (found && 'messageId' in found && found.messageId !== canonical.id) {
      const provisional = await findMessage(tx, { id: found.messageId, sentAt: found.sentAt });
      if (!(await mergeProvisional(tx, provisional, canonical))) {
        logEcho(logger, account, 'PROVIDER_ID_CONFLICT');
        return;
      }
    } else if (!found || 'placeholder' in found) {
      if (kind === 'zalo_msg_id') {
        const claim = await claimProviderKey(tx, account.id, providerKey, canonical);
        if (claim.claimed && claim.pendingRecallAt !== null) {
          await tx.execute(sql`UPDATE messages SET recalled_at = ${claim.pendingRecallAt}, updated_at = now()
            WHERE id = ${canonical.id} AND sent_at = ${canonical.sentAt} AND recalled_at IS NULL`);
          await clearPreviewIfLast(tx, canonical.conversationId, canonical.id);
        }
      } else await claimCliKey(tx, account.id, canonical.conversationId, providerKey, canonical);
    }
    // A phone sync may have stored this very message before, on its client id alone.
    const local =
      kind === 'zalo_msg_id' && result.cliMsgId !== null
        ? await findByKey(tx, account.id, 'cli_msg_id', result.cliMsgId, canonical.conversationId)
        : null;
    if (local && 'messageId' in local && local.messageId !== canonical.id) {
      const synced = await findMessage(tx, { id: local.messageId, sentAt: local.sentAt });
      if (synced.origin === 'other_device' && synced.zaloMsgId === null)
        await mergeProvisional(tx, synced, canonical);
    }
    if (
      (await setProviderIds(tx, canonical, {
        zaloMsgId: result.externalEventId,
        cliMsgId: result.cliMsgId,
        providerTs: result.sentAt,
      })) === 'conflict'
    )
      logEcho(logger, account, 'PROVIDER_ID_CONFLICT');
    if (result.cliMsgId !== null)
      await claimCliKey(tx, account.id, canonical.conversationId, result.cliMsgId, canonical);
  }
  const updated = await findMessage(tx, canonical);
  const current = await lockConversationState(tx, canonical.conversationId);
  // Preserve the latest visible message and its timestamp when replacing a provisional echo.
  const next = nextConversation(current, {
    id: canonical.id,
    sentAt: canonical.sentAt,
    origin: canonical.origin,
    direction: 'outbound',
    preview: updated.recalledAt === null ? previewOf(updated.text) : null,
  });
  await applyConversation(tx, canonical.conversationId, next);
  // A campaign message that read `unknown` had its preview cleared (send-result.ts).
  if (
    canonical.origin === 'campaign' &&
    updated.sendStatus === 'sent' &&
    updated.recalledAt === null
  )
    await restorePreviewIfLast(tx, canonical.conversationId, canonical.id, previewOf(updated.text));
}
export async function handleOwnEcho(
  tx: Tx,
  account: LockedAccount,
  event: InboundMessage,
  logger: Logger = defaultLogger,
): Promise<boolean> {
  const key =
    event.externalMessageId &&
    (await findByKey(tx, account.id, 'external_message_id', event.externalMessageId, null));
  if (!key || !('messageId' in key)) {
    logEcho(logger, account, 'ECHO_UNMATCHED');
    return false;
  }
  const message = await findMessage(tx, { id: key.messageId, sentAt: key.sentAt });
  if (message.sendStatus === 'failed') logEcho(logger, account, 'ECHO_AFTER_FAILED');
  await applySentResult(
    tx,
    account,
    {
      status: 'sent',
      tenantId: event.tenantId,
      channelAccountId: account.id,
      externalMessageId: event.externalMessageId!,
      externalEventId: event.externalEventId,
      cliMsgId: event.cliMsgId,
      sentAt: event.ts,
    },
    logger,
  );
  return true;
}
