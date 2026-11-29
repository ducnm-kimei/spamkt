// S7-10a: the worker's pub/sub consumer attributes replies only after the ingest outbox commits.
import type { z } from 'zod';
import { withTenant } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import {
  CHAT_EVENT_VERSION,
  MESSAGE_RECEIVED_EVENT,
  messageReceivedEventSchema,
} from '../chat/chat-events.js';
import { attributeInboundMessage } from './campaign-reply.repository.js';

export function createMessageReceivedReplySubscription(): EventSubscription<
  z.infer<typeof messageReceivedEventSchema>
> {
  return {
    type: MESSAGE_RECEIVED_EVENT,
    version: CHAT_EVENT_VERSION,
    schema: messageReceivedEventSchema,
    handle: async ({ tenantId, data }) => {
      if (data.direction !== 'inbound' || data.origin !== 'customer') return;
      await withTenant(tenantId, (tx) =>
        attributeInboundMessage(tx, { messageId: data.messageId, sentAt: data.sentAt }),
      );
    },
  };
}

export const messageReceivedReplySubscription = createMessageReceivedReplySubscription();
