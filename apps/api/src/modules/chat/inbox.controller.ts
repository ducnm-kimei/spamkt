// S2-13; US-INB-04/05; permissions.md §5, §8; invariants 2, 7. One permission per route
// (chat.view); the conversation scope (chat.view ∪ chat.queue) and the phone flag are built in the
// service, in the same transaction as the read. Out of scope, another tenant's or a malformed id:
// the same 404. no-store on every response (the app middleware also covers errors).
import { Controller, Get, Header, Inject, Param, Query, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  INBOX_CONVERSATION_STATUSES,
  INBOX_PAGE_DEFAULT_LIMIT,
  INBOX_PAGE_MAX_LIMIT,
  INBOX_QUEUE_FILTERS,
  type ConversationCounts,
  type ConversationDetail,
  type ConversationList,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { INVALID_BRANCH_FILTER, parseBranchFilter } from '../rbac/scope-sql.js';
import { ConversationCountsDto, ConversationDetailDto, ConversationListDto } from './inbox.dto.js';
import { InboxService } from './inbox.service.js';

function queryOf(query: unknown) {
  const raw: Record<string, unknown> = { ...(query && typeof query === 'object' ? query : {}) };
  const filter = parseBranchFilter(raw);
  delete raw.branchIds;
  return { raw, filter };
}
const BRANCH_IDS = {
  name: 'branchIds',
  required: false,
  schema: { type: 'string', description: 'Comma-separated UUIDs or all.' },
} as const;
const INVALID_QUERY = `Invalid query (${API_ERROR_CODES.BAD_REQUEST}, ${INVALID_BRANCH_FILTER}).`;

@ApiTags('conversations')
@Controller('conversations')
export class InboxController {
  constructor(@Inject(InboxService) private readonly inbox: InboxService) {}

  @Get()
  @RequirePermission('chat.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listConversations', summary: 'List scoped conversations.' })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string' } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: {
      type: 'integer',
      minimum: 1,
      maximum: INBOX_PAGE_MAX_LIMIT,
      default: INBOX_PAGE_DEFAULT_LIMIT,
    },
  })
  @ApiQuery(BRANCH_IDS)
  @ApiQuery({
    name: 'channelAccountId',
    required: false,
    schema: { type: 'string', format: 'uuid' },
  })
  @ApiQuery({ name: 'status', required: false, enum: [...INBOX_CONVERSATION_STATUSES] })
  @ApiQuery({ name: 'queue', required: false, enum: [...INBOX_QUEUE_FILTERS] })
  @ApiOkResponse({ type: ConversationListDto })
  @ApiProblemResponse(400, INVALID_QUERY)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.view and chat.queue (PERMISSION_DENIED).')
  async list(@Req() req: Request, @Query() query: unknown): Promise<ConversationList> {
    const { raw, filter } = queryOf(query);
    const gate = scopeAccessOf(req, 'chat.view', filter);
    return guarded(this.inbox.list(actorOf(req), gate.branchFilter, raw));
  }

  @Get('counts')
  @RequirePermission('chat.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getConversationCounts', summary: 'Count scoped inbox tabs.' })
  @ApiQuery(BRANCH_IDS)
  @ApiOkResponse({ type: ConversationCountsDto })
  @ApiProblemResponse(400, INVALID_QUERY)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.view and chat.queue (PERMISSION_DENIED).')
  async counts(@Req() req: Request, @Query() query: unknown): Promise<ConversationCounts> {
    const { raw, filter } = queryOf(query);
    const gate = scopeAccessOf(req, 'chat.view', filter);
    const actor = actorOf(req);
    if (Object.keys(raw).length > 0) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return guarded(this.inbox.counts(actor, gate.branchFilter));
  }

  @Get(':id')
  @RequirePermission('chat.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getConversation', summary: 'Get one scoped conversation.' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: ConversationDetailDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.view and chat.queue (PERMISSION_DENIED).')
  @ApiProblemResponse(
    404,
    `Missing, out of scope or another tenant's (${API_ERROR_CODES.NOT_FOUND}, same body).`,
  )
  async detail(@Req() req: Request, @Param('id') id: string): Promise<ConversationDetail> {
    const { filter } = queryOf(req.query);
    scopeAccessOf(req, 'chat.view', filter);
    return guarded(this.inbox.detail(actorOf(req), id, auditContextOf(req)));
  }
}
