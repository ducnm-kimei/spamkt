// S2-13; US-INB-04/05; permissions.md §5, §8; invariants 2, 7. One permission per route
// (chat.view); the conversation scope (chat.view ∪ chat.queue) and the phone flag are built in the
// service, in the same transaction as the read. Out of scope, another tenant's or a malformed id:
// the same 404. no-store on every response (the app middleware also covers errors).
// "Done" (US-INB-08) checks chat.send and is scoped by chat.send alone (no queue part), re-read
// by the service in its transaction (the guard's check is not the scope).
import { Controller, Get, Header, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  INBOX_CONVERSATION_STATUSES,
  INBOX_PAGE_DEFAULT_LIMIT,
  INBOX_PAGE_MAX_LIMIT,
  INBOX_QUEUE_FILTERS,
  INBOX_SLA_FILTERS,
  type ConversationCounts,
  type ConversationDetail,
  type ConversationDoneResult,
  type ConversationList,
  type MarkReadResult,
  type MessagePage,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { INVALID_BRANCH_FILTER, parseBranchFilter } from '../rbac/scope-sql.js';
import {
  ConversationCountsDto,
  ConversationDetailDto,
  ConversationDoneBodyDto,
  ConversationDoneResultDto,
  ConversationListDto,
  MarkReadBodyDto,
  MarkReadResultDto,
  MessagePageDto,
} from './inbox.dto.js';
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
const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const LIMIT = {
  name: 'limit',
  required: false,
  schema: {
    type: 'integer',
    minimum: 1,
    maximum: INBOX_PAGE_MAX_LIMIT,
    default: INBOX_PAGE_DEFAULT_LIMIT,
  },
} as const;
const UUID_SCHEMA = { type: 'string', format: 'uuid' } as const;
const NOT_FOUND = `Missing, out of scope or another tenant's (${API_ERROR_CODES.NOT_FOUND}, same body).`;
const NO_CHAT_VIEW = 'Missing chat.view and chat.queue (PERMISSION_DENIED).';

@ApiTags('conversations')
@Controller('conversations')
export class InboxController {
  constructor(@Inject(InboxService) private readonly inbox: InboxService) {}

  @Get()
  @RequirePermission('chat.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listConversations', summary: 'List scoped conversations.' })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string' } })
  @ApiQuery(LIMIT)
  @ApiQuery(BRANCH_IDS)
  @ApiQuery({
    name: 'channelAccountId',
    required: false,
    schema: { type: 'string', format: 'uuid' },
  })
  @ApiQuery({ name: 'status', required: false, enum: [...INBOX_CONVERSATION_STATUSES] })
  // S3-16d; US-INB-14/15; brainstorm §3.7; invariants 1, 2, 7: scoped overdue filter.
  @ApiQuery({ name: 'sla', required: false, enum: [...INBOX_SLA_FILTERS] })
  @ApiQuery({ name: 'queue', required: false, enum: [...INBOX_QUEUE_FILTERS] })
  // S3-17a; US-INB-17; brainstorm §3.1; invariants 1, 2, 7: filters inside the scoped WHERE.
  @ApiQuery({ name: 'unread', required: false, enum: ['true'] })
  @ApiQuery({
    name: 'q',
    required: false,
    description: 'Case-insensitive text in the conversation name or the last message preview.',
    schema: { type: 'string', minLength: 1, maxLength: 100 },
  })
  @ApiQuery({ name: 'assigneeUserId', required: false, schema: UUID_SCHEMA })
  @ApiQuery({
    name: 'tagId',
    required: false,
    description: "Needs customer.view; narrowed to the caller's customer.view scope.",
    schema: UUID_SCHEMA,
  })
  @ApiOkResponse({ type: ConversationListDto })
  @ApiProblemResponse(400, INVALID_QUERY)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    'Missing chat.view and chat.queue, or tagId without customer.view (PERMISSION_DENIED).',
  )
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

  @Get(':id/messages')
  @RequirePermission('chat.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listConversationMessages', summary: 'Page conversation messages.' })
  @ApiParam(ID_PARAM)
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string' } })
  @ApiQuery(LIMIT)
  @ApiOkResponse({ type: MessagePageDto })
  @ApiProblemResponse(400, `Invalid query (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_CHAT_VIEW)
  @ApiProblemResponse(404, NOT_FOUND)
  async messages(@Req() req: Request, @Param('id') id: string): Promise<MessagePage> {
    scopeAccessOf(req, 'chat.view');
    return guarded(this.inbox.messages(actorOf(req), id, req.query, auditContextOf(req)));
  }

  @Post(':id/read')
  @HttpCode(200)
  @RequirePermission('chat.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'markConversationRead', summary: 'Move my read marker.' })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: MarkReadBodyDto, required: false })
  @ApiOkResponse({ type: MarkReadResultDto })
  @ApiProblemResponse(400, `Invalid body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_CHAT_VIEW)
  @ApiProblemResponse(404, `${NOT_FOUND} Also a message outside this conversation.`)
  async read(@Req() req: Request, @Param('id') id: string): Promise<MarkReadResult> {
    scopeAccessOf(req, 'chat.view');
    return guarded(this.inbox.read(actorOf(req), id, req.body as unknown));
  }

  @Post(':id/done')
  @HttpCode(200)
  @RequirePermission('chat.send')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'markConversationDone', summary: 'Mark a conversation done.' })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: ConversationDoneBodyDto, required: false })
  @ApiOkResponse({ type: ConversationDoneResultDto })
  @ApiProblemResponse(400, `Invalid body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.send (PERMISSION_DENIED).')
  @ApiProblemResponse(404, `${NOT_FOUND} Outside the chat.send scope too.`)
  async done(@Req() req: Request, @Param('id') id: string): Promise<ConversationDoneResult> {
    scopeAccessOf(req, 'chat.send');
    return guarded(this.inbox.done(actorOf(req), id, req.body as unknown));
  }
}
