// S2-14a; US-INB-06; permissions.md §5, §8; CLAUDE.md invariants 2, 6, 7. Send a staff message
// (written `queued`, its send job in the outbox: never a direct gateway call) and retry a failed
// one. chat.send on both, scoped in the service's transaction: retry by chat.send alone; a new
// message by chat.send, or (S3-06a, permissions.md §7.1 items 2b-2d) an unassigned 1-1 thread of a
// branch covered by chat.queue or chat.view branch/all, whose first sender becomes the customer's
// `sale`. Out of scope, another tenant's or a malformed id: the same 404. no-store everywhere.
import { Controller, Header, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  CHAT_IMAGE_ERROR_CODES,
  CHAT_SEND_ERROR_CODES,
  type InboxMessage,
  SEND_IMAGE_MIME_TYPES,
  SEND_MESSAGE_TEXT_MAX,
  type SendMessageBody,
} from '@spamkt/shared';
import type { Request, Response } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { SameOriginBodyType } from '../../../platform/security/same-origin.guard.js';
import { actorOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { InboxMessageDto } from '../inbox.dto.js';
import { readReplyImageBody } from './image-upload.js';
import { OutboundService } from './outbound.service.js';

const TEXT_RULE = 'Not blank; at most 4000 code points (not UTF-16 units); sent as written.';
export class SendMessageBodyDto implements SendMessageBody {
  @ApiProperty({ format: 'uuid', description: 'Idempotency key.' }) externalMessageId!: string;
  @ApiProperty({ minLength: 1, maxLength: SEND_MESSAGE_TEXT_MAX, description: TEXT_RULE })
  text!: string;
}
export const OUTBOUND_MODELS = { SendMessageBodyDto };

const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const NOT_FOUND = `Missing, out of scope or another tenant's (${API_ERROR_CODES.NOT_FOUND}, same body).`;
const {
  CHANNEL_ACCOUNT_DISCONNECTED,
  CHANNEL_ACCOUNT_REMOVED,
  IDEMPOTENCY_KEY_REUSED,
  MESSAGE_NOT_RETRYABLE,
} = CHAT_SEND_ERROR_CODES;

@ApiTags('conversations')
@Controller()
export class OutboundController {
  constructor(@Inject(OutboundService) private readonly outbound: OutboundService) {}

  @Post('conversations/:id/messages')
  @HttpCode(202)
  @RequirePermission('chat.send')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'sendConversationMessage',
    summary: 'Queue a staff message.',
    description:
      "Allowed within the chat.send scope, or into an unassigned 1-1 conversation (no sale assignee) of a branch where the caller has chat.queue or chat.view branch/all. The first sender into such a conversation becomes the customer's sale assignee in the same transaction; a concurrent loser still sends.",
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: SendMessageBodyDto })
  @ApiAcceptedResponse({ type: InboxMessageDto })
  @ApiProblemResponse(400, `Invalid body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.send (PERMISSION_DENIED).')
  @ApiProblemResponse(
    404,
    `${NOT_FOUND} Outside the chat.send scope and not an unassigned conversation of the caller's queue too.`,
  )
  @ApiProblemResponse(
    409,
    `Zalo account removed (${CHANNEL_ACCOUNT_REMOVED}), disconnected (${CHANNEL_ACCOUNT_DISCONNECTED}) or key used for another message (${IDEMPOTENCY_KEY_REUSED}).`,
  )
  async send(@Req() req: Request, @Param('id') id: string): Promise<InboxMessage> {
    scopeAccessOf(req, 'chat.send');
    return guarded(this.outbound.send(actorOf(req), id, req.body as unknown));
  }

  @Post('conversations/:id/images')
  @HttpCode(202)
  @RequirePermission('chat.send')
  @Header('Cache-Control', 'no-store')
  @SameOriginBodyType(...SEND_IMAGE_MIME_TYPES)
  @ApiOperation({
    operationId: 'sendConversationImage',
    summary: 'Queue a staff image.',
    description:
      'Uploads one image as the raw request body (image/jpeg, image/png, image/gif or image/webp, at most 25 MiB) with X-Client-Message-Id as the idempotency key. Same scope/queue rules as sending a text message; the stored attachment is returned with a short-lived signed URL.',
  })
  @ApiParam(ID_PARAM)
  @ApiHeader({
    name: 'X-Client-Message-Id',
    required: true,
    description: 'Idempotency key (UUID).',
    schema: { type: 'string', format: 'uuid' },
  })
  @ApiConsumes(...SEND_IMAGE_MIME_TYPES)
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiAcceptedResponse({ type: InboxMessageDto })
  @ApiProblemResponse(
    400,
    `Invalid idempotency key or image (${CHAT_IMAGE_ERROR_CODES.IMAGE_INVALID}, ${API_ERROR_CODES.BAD_REQUEST}).`,
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.send (PERMISSION_DENIED).')
  @ApiProblemResponse(404, `${NOT_FOUND} Outside the chat.send scope and queue reach too.`)
  @ApiProblemResponse(
    409,
    `Zalo account removed (${CHANNEL_ACCOUNT_REMOVED}), disconnected (${CHANNEL_ACCOUNT_DISCONNECTED}) or key used for another message (${IDEMPOTENCY_KEY_REUSED}).`,
  )
  @ApiProblemResponse(413, `Image over 25 MiB (${CHAT_IMAGE_ERROR_CODES.IMAGE_TOO_LARGE}).`)
  @ApiProblemResponse(
    415,
    `Unsupported image type (${CHAT_IMAGE_ERROR_CODES.IMAGE_UNSUPPORTED}, ${API_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE}).`,
  )
  @ApiProblemResponse(503, `Media storage unavailable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}).`)
  async sendImage(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
  ): Promise<InboxMessage> {
    scopeAccessOf(req, 'chat.send');
    let bytes: Uint8Array;
    try {
      bytes = await readReplyImageBody(req);
    } catch (error) {
      res.setHeader('Connection', 'close');
      throw error;
    }
    const key = req.headers['x-client-message-id'];
    return guarded(
      this.outbound.sendImage(actorOf(req), id, Array.isArray(key) ? undefined : key, bytes),
    );
  }

  @Post('messages/:id/retry')
  @HttpCode(202)
  @RequirePermission('chat.send')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'retryMessage', summary: 'Queue a failed staff message again.' })
  @ApiParam(ID_PARAM)
  @ApiAcceptedResponse({ type: InboxMessageDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.send (PERMISSION_DENIED).')
  @ApiProblemResponse(404, `${NOT_FOUND} Outside the chat.send scope too.`)
  @ApiProblemResponse(
    409,
    `Not retryable (${MESSAGE_NOT_RETRYABLE}), Zalo account removed (${CHANNEL_ACCOUNT_REMOVED}) or disconnected (${CHANNEL_ACCOUNT_DISCONNECTED}).`,
  )
  async retry(@Req() req: Request, @Param('id') id: string): Promise<InboxMessage> {
    scopeAccessOf(req, 'chat.send');
    return guarded(this.outbound.retry(actorOf(req), id));
  }
}
