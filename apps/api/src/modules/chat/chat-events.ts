import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { messageOriginSchema, sessionStateSchema } from '@spamkt/shared';
import {
  CONVERSATION_STATUSES,
  MESSAGE_CONTENT_KINDS,
  MESSAGE_SEND_STATUSES,
} from '../../db/schema/index.js';
import { DbAccessError, sqlStateOf, type Tx } from '../../platform/db/index.js';

export const MESSAGE_RECEIVED_EVENT = 'message.received';
export const CONVERSATION_UPDATED_EVENT = 'conversation.updated';
export const CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT = 'channel_account.status_changed';
export const MESSAGE_STATUS_CHANGED_EVENT = 'message.status_changed';
export const CUSTOMER_ASSIGNEES_CHANGED_EVENT = 'customer.assignees_changed';
export const NOTE_CREATED_EVENT = 'note.created';
export const NOTE_DELETED_EVENT = 'note.deleted';
export const NOTIFICATIONS_CHANGED_EVENT = 'notifications.changed';
export const CUSTOMER_MERGED_EVENT = 'customer.merged';
export const CONVERSATION_SLA_OVERDUE_EVENT = 'conversation.sla_overdue';
export const CHAT_EVENT_VERSION = 1;
const instant = z.iso.datetime();
export const messageReceivedEventSchema = z.strictObject({
  conversationId: z.uuid(),
  messageId: z.uuid(),
  sentAt: instant,
  direction: z.enum(['inbound', 'outbound']),
  origin: messageOriginSchema,
  contentKind: z.enum(MESSAGE_CONTENT_KINDS),
  // S3-15a: true only for a customer message from the live listener; consumers other than push
  // ignore it (an older event without the field parses as false).
  live: z.boolean().default(false),
});
export const conversationUpdatedEventSchema = z.strictObject({
  conversationId: z.uuid(),
  status: z.enum(CONVERSATION_STATUSES),
  lastMessageAt: instant,
});
export const channelAccountStatusChangedEventSchema = z.strictObject({
  channelAccountId: z.uuid(),
  state: sessionStateSchema,
  reason: z
    .string()
    .regex(/^[a-z0-9_]{1,64}$/)
    .nullable(),
  at: instant,
});
// S2-14a: a send status change; ids and codes only (no text, no Zalo id).
export const messageStatusChangedEventSchema = z.strictObject({
  conversationId: z.uuid(),
  messageId: z.uuid(),
  sentAt: instant,
  status: z.enum(MESSAGE_SEND_STATUSES),
  error: z
    .string()
    .regex(/^[a-z0-9_]{1,64}$/)
    .nullable(),
});
// S3-06a: a change of a customer's assignees, through one of its conversations; ids and two flags
// (in the unassigned queue before / after), never a name or a kind.
const assigneeIds = z.array(z.uuid()).max(20);
export const customerAssigneesChangedEventSchema = z.strictObject({
  customerId: z.uuid(),
  conversationId: z.uuid(),
  addedUserIds: assigneeIds,
  removedUserIds: assigneeIds,
  queueBefore: z.boolean(),
  queueAfter: z.boolean(),
});
// S3-07a: an internal note written or deleted; ids only (never the body or a name).
export const noteCreatedEventSchema = z.strictObject({
  conversationId: z.uuid(),
  noteId: z.uuid(),
  authorUserId: z.uuid(),
  mentionedUserIds: z.array(z.uuid()).max(10),
});
export const noteDeletedEventSchema = z.strictObject({
  conversationId: z.uuid(),
  noteId: z.uuid(),
});
// S3-07b: someone's in-app notifications changed (phase c rings their bell); ids only, no count.
export const notificationsChangedEventSchema = z.strictObject({
  userIds: z.array(z.uuid()).min(1).max(50),
});
// S3-11e: ids only; S3-11f fans it out.
export const customerMergedEventSchema = z.strictObject({
  keptCustomerId: z.uuid(),
  mergedCustomerId: z.uuid(),
});
// S3-16c (US-INB-14; brainstorm §3.6; invariant 7): a wait passed the SLA; ids and the instant.
export const conversationSlaOverdueEventSchema = z.strictObject({
  conversationId: z.uuid(),
  awaitingReplySince: instant,
});
const schemas = {
  [MESSAGE_RECEIVED_EVENT]: messageReceivedEventSchema,
  [MESSAGE_STATUS_CHANGED_EVENT]: messageStatusChangedEventSchema,
  [CONVERSATION_UPDATED_EVENT]: conversationUpdatedEventSchema,
  [CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT]: channelAccountStatusChangedEventSchema,
  [CUSTOMER_ASSIGNEES_CHANGED_EVENT]: customerAssigneesChangedEventSchema,
  [NOTE_CREATED_EVENT]: noteCreatedEventSchema,
  [NOTE_DELETED_EVENT]: noteDeletedEventSchema,
  [NOTIFICATIONS_CHANGED_EVENT]: notificationsChangedEventSchema,
  [CUSTOMER_MERGED_EVENT]: customerMergedEventSchema,
  [CONVERSATION_SLA_OVERDUE_EVENT]: conversationSlaOverdueEventSchema,
};
class ChatEventError extends Error {
  readonly code = 'CHAT_EVENT_DB_FAILED';
  override readonly cause: { code: string } | undefined;
  constructor(state: string | undefined) {
    super('CHAT_EVENT_DB_FAILED');
    this.cause = state === undefined ? undefined : { code: state };
  }
}
export async function writeChatEvent<K extends keyof typeof schemas>(
  tx: Tx,
  type: K,
  payload: z.input<(typeof schemas)[K]>,
): Promise<void> {
  const checked = schemas[type].parse(payload);
  try {
    await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${type}, ${CHAT_EVENT_VERSION}, ${JSON.stringify(checked)}::jsonb)`);
  } catch (error) {
    if (error instanceof DbAccessError) throw error;
    const cause = (error as { cause?: unknown } | null)?.cause;
    if (cause instanceof DbAccessError) throw cause;
    throw new ChatEventError(sqlStateOf(error));
  }
}
