// S3-07c; US-INB-12; permissions.md §7.1 item 2g, §8; erd.md decision 24; CLAUDE.md invariants 1,
// 2, 7: the caller's in-app notifications. Authenticated, no permission of their own (everyone has
// a bell); each item's conversation is re-checked against the caller's scope at read time. no-store.
import { Controller, Get, Header, HttpCode, Inject, Post, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  INBOX_PAGE_MAX_LIMIT as MAX,
  type MarkNotificationsReadResult,
  NOTIFICATION_KINDS,
  NOTIFICATION_PAGE_DEFAULT_LIMIT as DEFAULT,
  NOTIFICATION_READ_MAX,
  type NotificationItem,
  type NotificationList,
  UNREAD_COUNT_CAP,
} from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { Authenticated } from '../../../platform/security/route-access.js';
import { actorOf } from '../../auth/me-sessions.controller.js';
import { NotificationsService } from './notifications.service.js';

export class NotificationConversationDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Group title or customer name; phones masked without customer.phone.full.',
  })
  name!: string | null;
}
export class NotificationCampaignDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
}
export class NotificationItemDto implements NotificationItem {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: NOTIFICATION_KINDS }) kind!: NotificationItem['kind'];
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) readAt!: string | null;
  @ApiProperty({
    type: NotificationConversationDto,
    nullable: true,
    description: 'null once the caller no longer sees the conversation (or has no chat access).',
  })
  conversation!: NotificationItem['conversation'];
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The note of a mention, only while its conversation is visible.',
  })
  noteId!: string | null;
  @ApiProperty({
    type: NotificationCampaignDto,
    nullable: true,
    description: 'Only for campaign kinds, while the caller still passes the campaign view scope.',
  })
  campaign!: NotificationItem['campaign'];
}
export class NotificationListDto implements NotificationList {
  @ApiProperty({ type: [NotificationItemDto], maxItems: MAX }) items!: NotificationItemDto[];
  @ApiProperty({ type: String, nullable: true, description: 'Opaque cursor of older items.' })
  nextCursor!: string | null;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: UNREAD_COUNT_CAP,
    description: 'Every unread row, capped.',
  })
  unreadCount!: number;
}
export class MarkNotificationsReadResultDto implements MarkNotificationsReadResult {
  @ApiProperty({ type: 'integer', minimum: 0, maximum: UNREAD_COUNT_CAP }) unreadCount!: number;
}
export const NOTIFICATION_MODELS = {
  NotificationConversationDto,
  NotificationCampaignDto,
  NotificationItemDto,
  NotificationListDto,
  MarkNotificationsReadResultDto,
};

@ApiTags('notifications')
@Controller('notifications')
@Authenticated()
export class NotificationsController {
  constructor(@Inject(NotificationsService) private readonly notifications: NotificationsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listNotifications',
    summary: 'My notifications, newest first.',
    description: 'Reload on the realtime event notifications.changed.',
  })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string' } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: MAX, default: DEFAULT },
  })
  @ApiOkResponse({ type: NotificationListDto })
  @ApiProblemResponse(400, `Invalid query (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  async list(@Req() req: Request): Promise<NotificationList> {
    return guarded(this.notifications.list(actorOf(req), req.query));
  }

  @Post('read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'markNotificationsRead',
    summary: 'Mark my notifications read.',
    description: 'Exactly one of { ids } or { all: true }; ids that are not mine are ignored.',
  })
  @ApiBody({
    schema: {
      oneOf: [
        {
          type: 'object',
          properties: {
            ids: {
              type: 'array',
              minItems: 1,
              maxItems: NOTIFICATION_READ_MAX,
              items: { type: 'string', format: 'uuid' },
            },
          },
          required: ['ids'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: { all: { type: 'boolean', enum: [true] } },
          required: ['all'],
          additionalProperties: false,
        },
      ],
    },
  })
  @ApiOkResponse({ type: MarkNotificationsReadResultDto })
  @ApiProblemResponse(400, `Invalid body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  async markRead(@Req() req: Request): Promise<MarkNotificationsReadResult> {
    return guarded(this.notifications.markRead(actorOf(req), req.body as unknown));
  }
}
