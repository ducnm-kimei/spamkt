// S3-08c; US-INB-13; permissions.md §7.1 items 2d, 2f, §8: the composer's quick replies for one
// conversation, rendered by the server (names masked without customer.phone.full). chat.send in the
// send scope (the queue included, nothing assigned); any miss is the same 404; no-store. Read only:
// sending stays POST /conversations/{id}/messages (invariant 6).
import { Controller, Get, Header, Inject, Param, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { API_ERROR_CODES, type ConversationQuickReplyList } from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { ConversationQuickReplyListDto } from './quick-replies.controller.js';
import { QuickRepliesService } from './quick-replies.service.js';

const DESCRIPTION =
  "Whole spa first, then each branch of the conversation's Zalo account list that the caller covers (chat.send or the queue reach; an assigned/own sender: a branch they hold a role at), by branch name then title; branchName names the branch. Rendered for this conversation; missing lists variables without data; gio_hen uses the nearest visible future confirmed appointment in Asia/Ho_Chi_Minh time (HH:mm dd/MM/yyyy). text is '' when there is nothing to insert (blank result, or tooLong): never the raw template. Insert into the composer; sending is POST /conversations/{id}/messages.";
const NOT_FOUND = `Missing, out of scope or another tenant's (${API_ERROR_CODES.NOT_FOUND}, same body). Scope: chat.send, or an unassigned 1-1 thread of the queue reach.`;

@ApiTags('conversations')
@Controller('conversations/:id')
export class ConversationQuickRepliesController {
  constructor(@Inject(QuickRepliesService) private readonly replies: QuickRepliesService) {}

  @Get('quick-replies')
  @RequirePermission('chat.send')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listConversationQuickReplies',
    summary: 'Quick replies for the composer.',
    description: DESCRIPTION,
  })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: ConversationQuickReplyListDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.send (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  async list(@Req() req: Request, @Param('id') id: string): Promise<ConversationQuickReplyList> {
    scopeAccessOf(req, 'chat.send');
    return guarded(this.replies.forConversation(actorOf(req), id, auditContextOf(req)));
  }
}
