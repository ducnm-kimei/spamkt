// S3-09b (US-INB-16, Q-10; permissions.md §2, §5): the original content of one recalled message,
// chat.recalled.view in the conversation's branch (re-read by the service in its transaction).
// POST, not GET: every call is an audited view (one row per call, see the service). Any miss is
// the same 404; no-store.
import { Controller, Header, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  INBOX_CONTENT_KINDS,
  MESSAGE_ORIGINS,
  type RecalledContent,
} from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { InboxAttachmentDto } from '../inbox.dto.js';
import { RecalledService } from './recalled.service.js';

const NAME = { type: String, nullable: true, minLength: 1, maxLength: 2000 } as const;
const MASKED = 'Phones masked without customer.phone.full.';
export class RecalledContentDto implements RecalledContent {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) conversationId!: string;
  @ApiProperty({ format: 'date-time' }) sentAt!: string;
  @ApiProperty({ format: 'date-time' }) recalledAt!: string;
  @ApiProperty({ enum: ['inbound', 'outbound'] }) direction!: RecalledContent['direction'];
  @ApiProperty({ enum: [...MESSAGE_ORIGINS] }) origin!: RecalledContent['origin'];
  @ApiProperty({ enum: [...INBOX_CONTENT_KINDS] }) contentKind!: RecalledContent['contentKind'];
  @ApiProperty({ type: String, nullable: true, maxLength: 20000, description: MASKED })
  text!: string | null;
  @ApiProperty({
    required: false,
    format: 'uri',
    maxLength: 2000,
    description: 'link only: the shared http(s) page; absent if a phone would be masked.',
  })
  linkUrl?: string;
  @ApiProperty(NAME) senderName!: string | null;
  @ApiProperty({ type: [InboxAttachmentDto], maxItems: 100 }) attachments!: InboxAttachmentDto[];
}
/** recalledContentBodySchema: no field (an empty object, or no body). */
export class RecalledContentBodyDto {}

export const RECALLED_MODELS = { RecalledContentDto, RecalledContentBodyDto };

const uuidParam = (name: string) => ({ name, schema: { type: 'string', format: 'uuid' } }) as const;
const NOT_FOUND = `Not a recalled message of this conversation, a merged echo, out of the chat.view or chat.recalled.view scope, or another tenant's (${API_ERROR_CODES.NOT_FOUND}, same body).`;

@ApiTags('conversations')
@Controller('conversations/:id/messages/:messageId')
export class RecalledController {
  constructor(@Inject(RecalledService) private readonly recalled: RecalledService) {}

  @Post('recalled-content')
  @HttpCode(200)
  @RequirePermission('chat.recalled.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'revealRecalledMessage',
    summary: 'Original content of a recalled message.',
    description:
      "Original content of one recalled message for chat.recalled.view in the conversation's branch; each call writes one message.recalled_viewed audit row. The message page never carries it.",
  })
  @ApiParam(uuidParam('id'))
  @ApiParam(uuidParam('messageId'))
  @ApiBody({ type: RecalledContentBodyDto, required: false })
  @ApiOkResponse({ type: RecalledContentDto })
  @ApiProblemResponse(400, `Invalid body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    'Missing chat.recalled.view, or chat.view and chat.queue (PERMISSION_DENIED).',
  )
  @ApiProblemResponse(404, NOT_FOUND)
  async reveal(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
  ): Promise<RecalledContent> {
    scopeAccessOf(req, 'chat.recalled.view');
    return guarded(
      this.recalled.reveal(actorOf(req), id, messageId, req.body as unknown, auditContextOf(req)),
    );
  }
}
