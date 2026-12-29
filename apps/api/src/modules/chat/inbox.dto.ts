// S2-13: OpenAPI mirrors of the shared inbox zod schemas (packages/shared/src/inbox.ts); the
// responses are parsed by those schemas. Never a Zalo id or a CDN URL.
import { ApiProperty } from '@nestjs/swagger';
import {
  INBOX_ATTACHMENT_KINDS,
  INBOX_ATTACHMENT_STATUSES,
  INBOX_CONTENT_KINDS,
  INBOX_CONVERSATION_STATUSES,
  INBOX_PAGE_MAX_LIMIT,
  INBOX_SEND_STATUSES,
  MESSAGE_ORIGINS,
  UNREAD_COUNT_CAP,
  threadTypeSchema,
  type ConversationCounts,
  type ConversationDetail,
  type ConversationDoneResult,
  type ConversationList,
  type ConversationListItem,
  type InboxAttachment,
  type InboxMessage,
  type MarkReadBody,
  type MarkReadResult,
  type MessagePage,
} from '@spamkt/shared';

type ChannelAccountView = ConversationDetail['channelAccount'];
type CustomerView = NonNullable<ConversationDetail['customer']>;
const DIRECTIONS = ['inbound', 'outbound'] as const;
const PHONE_VIEW = '^(\\+[1-9][0-9]{6,14}|0[1-9]xx xxx [0-9]{3}|xxxx xxx (?:[0-9]{3}|xxx))$';

export class ConversationListItemDto implements ConversationListItem {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ minLength: 1 }) branchName!: string;
  @ApiProperty({ format: 'uuid' }) channelAccountId!: string;
  @ApiProperty({ enum: [...threadTypeSchema.options] })
  threadType!: ConversationListItem['threadType'];
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) customerId!: string | null;
  @ApiProperty({ type: String, nullable: true, minLength: 1, maxLength: 2000 }) name!:
    string | null;
  @ApiProperty({ type: String, nullable: true, minLength: 1, maxLength: 2000 }) avatarName!:
    string | null;
  @ApiProperty({
    type: String,
    format: 'uri',
    nullable: true,
    description:
      '5-minute signed storage URL of the cached avatar; never the Zalo CDN URL. Conversation list and detail only.',
  })
  avatarUrl!: string | null;
  @ApiProperty({ enum: [...INBOX_CONVERSATION_STATUSES] })
  status!: ConversationListItem['status'];
  // S3-16d; US-INB-14/15; brainstorm §3.7; invariants 1, 2, 7: read-time SLA.
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) awaitingReplySince!:
    string | null;
  @ApiProperty({ type: Boolean }) slaOverdue!: boolean;
  @ApiProperty({ format: 'date-time' }) lastMessageAt!: string;
  @ApiProperty({ type: String, nullable: true, maxLength: 100 }) lastMessagePreview!: string | null;
  @ApiProperty({ type: String, enum: [...DIRECTIONS], nullable: true })
  lastMessageDirection!: ConversationListItem['lastMessageDirection'];
  @ApiProperty({ type: 'integer', minimum: 0, maximum: UNREAD_COUNT_CAP }) unreadCount!: number;
}
export class ConversationListDto implements ConversationList {
  @ApiProperty({ type: [ConversationListItemDto], maxItems: INBOX_PAGE_MAX_LIMIT })
  items!: ConversationListItemDto[];
  @ApiProperty({ type: String, nullable: true, description: 'Opaque cursor of the next page.' })
  nextCursor!: string | null;
}
export class ConversationCountsDto implements ConversationCounts {
  @ApiProperty({ type: 'integer', minimum: 0, maximum: UNREAD_COUNT_CAP }) unassigned!: number;
}
export class ConversationChannelAccountDto implements ChannelAccountView {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true, minLength: 1, maxLength: 200 }) displayName!:
    string | null;
  @ApiProperty({
    description: 'The Zalo account was removed: sending answers 409 CHANNEL_ACCOUNT_REMOVED.',
  })
  removed!: boolean;
  @ApiProperty({
    description:
      'The Zalo session needs a new QR scan: sending answers 409 CHANNEL_ACCOUNT_DISCONNECTED.',
  })
  needsReconnect!: boolean;
}
export class ConversationCustomerDto implements CustomerView {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true, minLength: 1, maxLength: 2000 }) displayName!:
    string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    pattern: PHONE_VIEW,
    description: 'E.164 with customer.phone.full (audited), otherwise masked.',
  })
  phone!: string | null;
  @ApiProperty({ description: 'The customer sent a stop keyword: no campaign (S6-06).' })
  optedOut!: boolean;
}
export class ConversationDetailDto extends ConversationListItemDto implements ConversationDetail {
  @ApiProperty({ format: 'date-time' }) statusAt!: string;
  @ApiProperty({
    description:
      'Display only: the conversation is in the caller chat.send scope; send, retry and done still check.',
  })
  canSend!: boolean;
  @ApiProperty({
    description:
      "Display only: chat.recalled.view covers this conversation's branch. The route checks again.",
  })
  canViewRecalled!: boolean;
  @ApiProperty({ type: ConversationChannelAccountDto })
  channelAccount!: ConversationChannelAccountDto;
  @ApiProperty({ type: ConversationCustomerDto, nullable: true })
  customer!: ConversationCustomerDto | null;
}
const CODE = '^[a-z0-9_]{1,64}$';
const SIZE = { type: 'integer', minimum: 0, nullable: true } as const;
const NAME = { type: String, nullable: true, minLength: 1, maxLength: 2000 } as const;
// A signed link valid at most 5 minutes; null when not stored (or no storage configured).
const MEDIA_URL = { type: String, format: 'uri', nullable: true } as const;
export class InboxAttachmentDto implements InboxAttachment {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: [...INBOX_ATTACHMENT_KINDS] }) kind!: InboxAttachment['kind'];
  @ApiProperty({ enum: [...INBOX_ATTACHMENT_STATUSES] }) status!: InboxAttachment['status'];
  @ApiProperty({ type: String, nullable: true }) mimeType!: string | null;
  @ApiProperty(SIZE) sizeBytes!: number | null;
  @ApiProperty(SIZE) width!: number | null;
  @ApiProperty(SIZE) height!: number | null;
  @ApiProperty(NAME) fileName!: string | null;
  @ApiProperty(MEDIA_URL) url!: string | null;
  @ApiProperty(MEDIA_URL) thumbnailUrl!: string | null;
  @ApiProperty({ type: String, nullable: true, pattern: CODE }) errorCode!: string | null;
}
export class InboxMessageSenderDto implements NonNullable<InboxMessage['sentBy']> {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ minLength: 1 }) name!: string;
}
export class InboxMessageDto implements InboxMessage {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'date-time' }) sentAt!: string;
  @ApiProperty({ enum: [...DIRECTIONS] }) direction!: InboxMessage['direction'];
  @ApiProperty({ enum: [...MESSAGE_ORIGINS] }) origin!: InboxMessage['origin'];
  @ApiProperty({ enum: [...INBOX_CONTENT_KINDS] }) contentKind!: InboxMessage['contentKind'];
  @ApiProperty({ type: String, nullable: true, maxLength: 20000, description: 'null if recalled.' })
  text!: string | null;
  @ApiProperty() recalled!: boolean;
  @ApiProperty({ type: String, enum: [...INBOX_SEND_STATUSES], nullable: true })
  sendStatus!: InboxMessage['sendStatus'];
  @ApiProperty({ type: String, nullable: true, pattern: CODE }) sendError!: string | null;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) externalMessageId!: string | null;
  @ApiProperty({ type: InboxMessageSenderDto, nullable: true })
  sentBy!: InboxMessageSenderDto | null;
  @ApiProperty(NAME) senderName!: string | null;
  @ApiProperty({
    required: false,
    format: 'uri',
    maxLength: 2000,
    description:
      'link only: the shared http(s) page; absent if recalled or a phone would be masked.',
  })
  linkUrl?: string;
  @ApiProperty({ type: [InboxAttachmentDto], maxItems: 100 }) attachments!: InboxAttachmentDto[];
}
export class MessagePageDto implements MessagePage {
  @ApiProperty({ type: [InboxMessageDto], maxItems: INBOX_PAGE_MAX_LIMIT })
  items!: InboxMessageDto[];
  @ApiProperty({ type: String, nullable: true, description: 'Opaque cursor of older messages.' })
  nextCursor!: string | null;
}
export class MarkReadBodyDto implements MarkReadBody {
  @ApiProperty({ required: false, format: 'uuid', description: 'Default: the last message.' })
  messageId?: string;
}
export class MarkReadResultDto implements MarkReadResult {
  @ApiProperty({ format: 'uuid' }) conversationId!: string;
  @ApiProperty({ format: 'date-time' }) lastReadAt!: string;
  @ApiProperty({ type: 'integer', minimum: 0, maximum: UNREAD_COUNT_CAP }) unreadCount!: number;
}
export class ConversationDoneBodyDto {}
export class ConversationDoneResultDto implements ConversationDoneResult {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: ['done'] }) status!: 'done';
  @ApiProperty({ format: 'date-time' }) statusAt!: string;
}
export const INBOX_MODELS = {
  ConversationListItemDto,
  ConversationListDto,
  ConversationCountsDto,
  ConversationChannelAccountDto,
  ConversationCustomerDto,
  ConversationDetailDto,
  InboxAttachmentDto,
  InboxMessageSenderDto,
  InboxMessageDto,
  MessagePageDto,
  MarkReadBodyDto,
  MarkReadResultDto,
  ConversationDoneBodyDto,
  ConversationDoneResultDto,
};
