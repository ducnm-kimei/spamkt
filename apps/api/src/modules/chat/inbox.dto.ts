// S2-13: OpenAPI mirrors of the shared inbox zod schemas (packages/shared/src/inbox.ts); the
// responses are parsed by those schemas. Never a Zalo id or a CDN URL.
import { ApiProperty } from '@nestjs/swagger';
import {
  INBOX_CONVERSATION_STATUSES,
  INBOX_PAGE_MAX_LIMIT,
  UNREAD_COUNT_CAP,
  threadTypeSchema,
  type ConversationCounts,
  type ConversationDetail,
  type ConversationList,
  type ConversationListItem,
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
  @ApiProperty({ enum: [...INBOX_CONVERSATION_STATUSES] })
  status!: ConversationListItem['status'];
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
}
export class ConversationCustomerDto implements CustomerView {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true, minLength: 1, maxLength: 2000 }) displayName!:
    string | null;
  @ApiProperty({ format: 'uuid' }) primaryBranchId!: string;
  @ApiProperty({ minLength: 1 }) primaryBranchName!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    pattern: PHONE_VIEW,
    description: 'E.164 with customer.phone.full (audited), otherwise masked.',
  })
  phone!: string | null;
}
export class ConversationDetailDto extends ConversationListItemDto implements ConversationDetail {
  @ApiProperty({ format: 'date-time' }) statusAt!: string;
  @ApiProperty({ type: ConversationChannelAccountDto })
  channelAccount!: ConversationChannelAccountDto;
  @ApiProperty({ type: ConversationCustomerDto, nullable: true })
  customer!: ConversationCustomerDto | null;
}
export const INBOX_MODELS = {
  ConversationListItemDto,
  ConversationListDto,
  ConversationCountsDto,
  ConversationChannelAccountDto,
  ConversationCustomerDto,
  ConversationDetailDto,
};
