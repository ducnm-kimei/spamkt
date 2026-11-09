// S2-14a; US-INB-06; permissions.md §5, §8; CLAUDE.md invariants 2, 6, 7. Send a staff message
// (written `queued`, its send job in the outbox: never a direct gateway call) and retry a failed
// one. chat.send on both, scoped in the service's transaction: retry by chat.send alone; a new
// message by chat.send, or (S3-06a, permissions.md §7.1 items 2b-2d) an unassigned 1-1 thread of a
// branch covered by chat.queue or chat.view branch/all, whose first sender becomes the customer's
// `sale`. Out of scope, another tenant's or a malformed id: the same 404. no-store everywhere.
import { Controller, Header, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  CHAT_SEND_ERROR_CODES,
  type InboxMessage,
  SEND_MESSAGE_TEXT_MAX,
  type SendMessageBody,
} from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { InboxMessageDto } from '../inbox.dto.js';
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
const { CHANNEL_ACCOUNT_REMOVED, IDEMPOTENCY_KEY_REUSED, MESSAGE_NOT_RETRYABLE } =
  CHAT_SEND_ERROR_CODES;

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
    `Zalo account removed (${CHANNEL_ACCOUNT_REMOVED}) or key used for another message (${IDEMPOTENCY_KEY_REUSED}).`,
  )
  async send(@Req() req: Request, @Param('id') id: string): Promise<InboxMessage> {
    scopeAccessOf(req, 'chat.send');
    return guarded(this.outbound.send(actorOf(req), id, req.body as unknown));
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
    `Not retryable (${MESSAGE_NOT_RETRYABLE}) or Zalo account removed (${CHANNEL_ACCOUNT_REMOVED}).`,
  )
  async retry(@Req() req: Request, @Param('id') id: string): Promise<InboxMessage> {
    scopeAccessOf(req, 'chat.send');
    return guarded(this.outbound.retry(actorOf(req), id));
  }
}
