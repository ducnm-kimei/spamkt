import { v7 as uuidv7 } from 'uuid';
import type { IngestHandlers } from '../../channel/inbound/ingest.js';
import { contentKindOf, messageTime, nextConversation, previewOf } from './conversation-state.js';
import { claimProviderKey, insertMessage } from './message.repository.js';
import { applyConversation, findOrCreateCustomer, lockConversation } from './thread.repository.js';

class OriginNotSupportedYet extends Error {
  readonly code = 'ORIGIN_NOT_SUPPORTED_YET';
  constructor() {
    super('ORIGIN_NOT_SUPPORTED_YET');
  }
}
export const messageHandler: NonNullable<IngestHandlers['message']> = async (
  tx,
  account,
  event,
) => {
  if (event.origin === 'staff' || event.origin === 'campaign') throw new OriginNotSupportedYet();
  const { sentAt, outOfWindow } = messageTime(event.ts, event.receivedAt);
  const id = uuidv7();
  const claim = await claimProviderKey(tx, account.id, event.externalEventId, { id, sentAt });
  if (!claim.claimed) return;
  const customerId =
    event.threadType === 'user'
      ? await findOrCreateCustomer(
          tx,
          account,
          event.threadId,
          event.origin === 'customer' ? event.senderName : null,
        )
      : null;
  const contentKind = contentKindOf(event.msgType);
  const msg = {
    id,
    sentAt,
    origin: event.origin,
    direction: event.direction,
    preview:
      claim.pendingRecallAt === null && contentKind === 'text' ? previewOf(event.text) : null,
  };
  const conversation = await lockConversation(
    tx,
    account,
    event.threadType,
    event.threadId,
    customerId,
    nextConversation(null, msg)!,
  );
  await insertMessage(tx, {
    ...event,
    id,
    sentAt,
    conversationId: conversation.id,
    channelAccountId: account.id,
    contentKind,
    zaloMsgId: event.externalEventId,
    providerTs: event.ts,
    recalledAt: claim.pendingRecallAt,
  });
  if (!conversation.created && !outOfWindow)
    await applyConversation(tx, conversation.id, nextConversation(conversation, msg));
};
