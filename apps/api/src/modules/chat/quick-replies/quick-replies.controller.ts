// S3-08b; US-INB-13; permissions.md §7.1 item 2f, §8: quick reply management (Settings → Quick
// replies, S3-17c). List with chat.send (S3-08c); create, edit and delete with chat.assign over the
// branch (whole spa: also tenant.settings). Any miss is the same 404; no-store. Composing for one
// conversation: conversation-quick-replies.controller.ts; sending stays POST
// /conversations/{id}/messages.
import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  type ConversationQuickReply,
  type ConversationQuickReplyList,
  type CreateQuickReplyBody,
  QUICK_REPLY_BODY_MAX as BODY_MAX,
  QUICK_REPLY_ERROR_CODES,
  QUICK_REPLY_MAX_PER_TENANT as MAX,
  QUICK_REPLY_TITLE_MAX as TITLE_MAX,
  QUICK_REPLY_VARIABLES,
  type QuickReply,
  type QuickReplyList,
  SEND_TEXT_MAX,
  type UpdateQuickReplyBody,
} from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { QuickRepliesService } from './quick-replies.service.js';

const BRANCH = 'null: the whole spa; else one active branch. Never changes.';
const VARIABLES = 'Variables {ten_khach} and {gio_hen} are filled when composing (S3-08c).';
export class QuickReplyDto implements QuickReply {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: BRANCH })
  branchId!: string | null;
  @ApiProperty({ minLength: 1, maxLength: TITLE_MAX }) title!: string;
  @ApiProperty({ minLength: 1, maxLength: BODY_MAX, description: VARIABLES }) body!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
  @ApiProperty({ description: 'Display only: the server checks every write.' }) canEdit!: boolean;
}
export class QuickReplyListDto implements QuickReplyList {
  @ApiProperty({ type: [QuickReplyDto], maxItems: MAX }) items!: QuickReplyDto[];
}
const TEXT =
  "What the composer inserts. '' when nothing is to be inserted (blank after filling, or tooLong): never the raw template.";
const MISSING =
  'Variables without data, rendered as nothing; gio_hen uses the nearest visible future confirmed appointment.';
/** S3-08c: one reply rendered for a conversation (conversation-quick-replies.controller.ts). */
export class ConversationQuickReplyDto implements ConversationQuickReply {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: BRANCH })
  branchId!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: "The reply's branch name; null = whole spa.",
  })
  branchName!: string | null;
  @ApiProperty({ minLength: 1, maxLength: TITLE_MAX }) title!: string;
  @ApiProperty({ maxLength: SEND_TEXT_MAX, description: TEXT }) text!: string;
  @ApiProperty({
    type: 'array',
    items: { type: 'string', enum: [...QUICK_REPLY_VARIABLES] },
    uniqueItems: true,
    description: MISSING,
  })
  missing!: ConversationQuickReply['missing'];
  @ApiProperty({ description: `Filled result over ${SEND_TEXT_MAX} chars: text is ''.` })
  tooLong!: boolean;
}
export class ConversationQuickReplyListDto implements ConversationQuickReplyList {
  @ApiProperty({ type: [ConversationQuickReplyDto], maxItems: MAX })
  items!: ConversationQuickReplyDto[];
}
export class CreateQuickReplyBodyDto implements CreateQuickReplyBody {
  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: BRANCH })
  branchId!: string | null;
  @ApiProperty({ minLength: 1, maxLength: TITLE_MAX, description: 'Not blank.' }) title!: string;
  @ApiProperty({ minLength: 1, maxLength: BODY_MAX, description: VARIABLES }) body!: string;
}
export class UpdateQuickReplyBodyDto implements UpdateQuickReplyBody {
  @ApiProperty({ type: 'integer', minimum: 1, description: 'Version last read.' }) version!: number;
  @ApiProperty({ required: false, minLength: 1, maxLength: TITLE_MAX }) title?: string;
  @ApiProperty({ required: false, minLength: 1, maxLength: BODY_MAX }) body?: string;
}

export const QUICK_REPLY_MODELS = {
  QuickReplyDto,
  QuickReplyListDto,
  ConversationQuickReplyDto,
  ConversationQuickReplyListDto,
  CreateQuickReplyBodyDto,
  UpdateQuickReplyBodyDto,
};

const ID = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const { QUICK_REPLY_LIMIT_REACHED, QUICK_REPLY_TITLE_TAKEN, VERSION_CONFLICT } =
  QUICK_REPLY_ERROR_CODES;
const BAD = `Invalid body (${API_ERROR_CODES.BAD_REQUEST}).`;
const WRITE_403 =
  'Missing chat.assign, or tenant.settings for a whole-spa reply (PERMISSION_DENIED).';
const NOT_FOUND = `Missing, another tenant's, or a branch outside chat.assign (${API_ERROR_CODES.NOT_FOUND}, same body).`;
const TAKEN = `The title (any case) exists in the same place (${QUICK_REPLY_TITLE_TAKEN}).`;

@ApiTags('quick-replies')
@Controller('quick-replies')
export class QuickRepliesController {
  constructor(@Inject(QuickRepliesService) private readonly replies: QuickRepliesService) {}

  @Get()
  @RequirePermission('chat.send')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listQuickReplies',
    summary: 'Whole spa first, then by title.',
    description: `Whole-spa replies and those of the branches of chat.send ∪ chat.assign (at most ${MAX}, no pages).`,
  })
  @ApiOkResponse({ type: QuickReplyListDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.send (PERMISSION_DENIED).')
  async list(@Req() req: Request): Promise<QuickReplyList> {
    scopeAccessOf(req, 'chat.send');
    return guarded(this.replies.list(actorOf(req)));
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('chat.assign')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createQuickReply', summary: 'Create a quick reply.' })
  @ApiBody({ type: CreateQuickReplyBodyDto })
  @ApiCreatedResponse({ type: QuickReplyDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, WRITE_403)
  @ApiProblemResponse(404, `${NOT_FOUND} Also an archived branch.`)
  @ApiProblemResponse(409, `${MAX} replies already (${QUICK_REPLY_LIMIT_REACHED}), or ${TAKEN}`)
  async create(@Req() req: Request): Promise<QuickReply> {
    scopeAccessOf(req, 'chat.assign');
    return guarded(this.replies.create(actorOf(req), req.body as unknown, auditContextOf(req)));
  }

  @Patch(':id')
  @RequirePermission('chat.assign')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'updateQuickReply',
    summary: 'Edit title and/or body (optimistic `version`).',
    description: 'An identical edit changes nothing (200, same version).',
  })
  @ApiParam(ID)
  @ApiBody({ type: UpdateQuickReplyBodyDto })
  @ApiOkResponse({ type: QuickReplyDto })
  @ApiProblemResponse(400, `${BAD} branchId cannot change.`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, WRITE_403)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, `Stale version (${VERSION_CONFLICT}), or ${TAKEN}`)
  async update(@Req() req: Request, @Param('id') id: string): Promise<QuickReply> {
    scopeAccessOf(req, 'chat.assign');
    return guarded(this.replies.update(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('chat.assign')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'deleteQuickReply', summary: 'Delete; a repeat is 404.' })
  @ApiParam(ID)
  @ApiNoContentResponse({ description: 'Deleted.' })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, WRITE_403)
  @ApiProblemResponse(404, NOT_FOUND)
  async remove(@Req() req: Request, @Param('id') id: string): Promise<void> {
    scopeAccessOf(req, 'chat.assign');
    await guarded(this.replies.remove(actorOf(req), id, auditContextOf(req)));
  }
}
