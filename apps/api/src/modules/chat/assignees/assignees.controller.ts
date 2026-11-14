// S3-06b; US-INB-10; permissions.md §2, §5, §7.1 items 2b, 6, §8; CLAUDE.md invariants 2, 3, 8.
// A customer's assignees under its conversation (chat.assign is per branch; the panel is in the
// inbox): list with chat.view, writes with chat.assign (Q-36 default: over every 1-1 thread of the
// customer). Any miss is the same 404. Ids, full names, kinds and dates only; no-store.
// S3-17b (brainstorm §3.2): the list's canAssign flag and GET …/candidates (chat.assign, the write
// scope); declared before the :userId routes.
import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import {
  type AddAssigneeBody,
  API_ERROR_CODES,
  ASSIGNEE_CANDIDATES_MAX,
  ASSIGNEE_KINDS,
  type Assignee,
  type AssigneeCandidate,
  type AssigneeCandidateList,
  type AssigneeList,
  CHAT_ASSIGN_ERROR_CODES,
  CUSTOMER_ERROR_CODES,
  type TransferAssigneeBody,
} from '@spamkt/shared';
import type { Request, Response } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { AssigneesService } from './assignees.service.js';

export class AssigneeDto implements Assignee {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty({ minLength: 1, description: 'Full name of the staff member.' }) name!: string;
  @ApiProperty({ enum: [...ASSIGNEE_KINDS] }) kind!: Assignee['kind'];
  @ApiProperty({ enum: ['auto', 'manual'], description: 'auto: first reply into the queue.' })
  mode!: Assignee['mode'];
  @ApiProperty({ format: 'date-time' }) assignedAt!: string;
}
export class AssigneeListDto implements AssigneeList {
  @ApiProperty({ type: [AssigneeDto] }) items!: AssigneeDto[];
  @ApiProperty({
    description:
      'Display flag: chat.assign over the write scope of this conversation. The write routes check again.',
  })
  canAssign!: boolean;
}
export class AssigneeCandidateDto implements AssigneeCandidate {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty({ minLength: 1, description: 'Full name of the staff member.' }) name!: string;
}
export class AssigneeCandidateListDto implements AssigneeCandidateList {
  @ApiProperty({ type: [AssigneeCandidateDto], maxItems: ASSIGNEE_CANDIDATES_MAX })
  items!: AssigneeCandidateDto[];
}
export class AddAssigneeBodyDto implements AddAssigneeBody {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty({ enum: [...ASSIGNEE_KINDS] }) kind!: AddAssigneeBody['kind'];
}
export class TransferAssigneeBodyDto implements TransferAssigneeBody {
  @ApiProperty({ format: 'uuid', description: 'Takes the kind of the assignee removed.' })
  toUserId!: string;
}
export const ASSIGNEE_MODELS = {
  AssigneeDto,
  AssigneeListDto,
  AssigneeCandidateDto,
  AssigneeCandidateListDto,
  AddAssigneeBodyDto,
  TransferAssigneeBodyDto,
};

const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const USER_PARAM = { name: 'userId', schema: { type: 'string', format: 'uuid' } } as const;
const NOT_FOUND = `Missing, out of scope or another tenant's (${API_ERROR_CODES.NOT_FOUND}, same body).`;
const WRITE_NOT_FOUND = `${NOT_FOUND} Also a group conversation, or chat.assign not covering the branch of every 1-1 conversation of the customer.`;
const NO_ASSIGN = 'Missing chat.assign (PERMISSION_DENIED), even to assign oneself.';
const { ASSIGNEE_EXISTS, ASSIGNEE_NOT_ELIGIBLE } = CHAT_ASSIGN_ERROR_CODES;
const MERGED = `The customer was merged into another profile; reload (${CUSTOMER_ERROR_CODES.CUSTOMER_MERGED}).`;
const EXISTS = `Already an assignee of the customer with another kind (${ASSIGNEE_EXISTS}).`;
const CANDIDATES = `Up to ${ASSIGNEE_CANDIDATES_MAX} active staff with a role at the conversation's branch or chain-wide, chat.view and not yet an assignee, by name. A suggestion: POST still checks (${ASSIGNEE_NOT_ELIGIBLE}).`;
const NOT_ELIGIBLE = `Not active, no role at the conversation's branch, or would not see the conversation (${ASSIGNEE_NOT_ELIGIBLE}).`;

@ApiTags('conversations')
@Controller('conversations/:id/assignees')
export class AssigneesController {
  constructor(@Inject(AssigneesService) private readonly assignees: AssigneesService) {}

  @Get()
  @RequirePermission('chat.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listConversationAssignees', summary: 'List the assignees.' })
  @ApiParam(ID_PARAM)
  @ApiOkResponse({ type: AssigneeListDto, description: 'A group conversation: an empty list.' })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.view and chat.queue (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  async list(@Req() req: Request, @Param('id') id: string): Promise<AssigneeList> {
    scopeAccessOf(req, 'chat.view');
    return guarded(this.assignees.list(actorOf(req), id));
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('chat.assign')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'addConversationAssignee',
    summary: "Assign a staff member to the conversation's customer.",
    description:
      '201 when added; 200 when the same person is already assigned with the same kind (nothing written).',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: AddAssigneeBodyDto })
  @ApiCreatedResponse({ type: AssigneeDto })
  @ApiOkResponse({ type: AssigneeDto })
  @ApiProblemResponse(400, `Invalid body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_ASSIGN)
  @ApiProblemResponse(404, WRITE_NOT_FOUND)
  @ApiProblemResponse(409, `${EXISTS} ${MERGED}`)
  @ApiProblemResponse(422, NOT_ELIGIBLE)
  async add(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
  ): Promise<Assignee> {
    scopeAccessOf(req, 'chat.assign');
    const { created, assignee } = await guarded(
      this.assignees.add(actorOf(req), id, req.body as unknown),
    );
    if (!created) res.status(200);
    return assignee;
  }

  @Get('candidates')
  @RequirePermission('chat.assign')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listConversationAssigneeCandidates',
    summary: 'Suggested assignees.',
    description: CANDIDATES,
  })
  @ApiParam(ID_PARAM)
  @ApiQuery({ name: 'q', required: false, schema: { type: 'string', maxLength: 100 } })
  @ApiOkResponse({ type: AssigneeCandidateListDto })
  @ApiProblemResponse(400, `Invalid query (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.assign (PERMISSION_DENIED).')
  @ApiProblemResponse(404, WRITE_NOT_FOUND)
  async candidates(@Req() req: Request, @Param('id') id: string): Promise<AssigneeCandidateList> {
    scopeAccessOf(req, 'chat.assign');
    return guarded(this.assignees.candidates(actorOf(req), id, req.query));
  }

  @Delete(':userId')
  @HttpCode(204)
  @RequirePermission('chat.assign')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'removeConversationAssignee', summary: 'Remove an assignee.' })
  @ApiParam(ID_PARAM)
  @ApiParam(USER_PARAM)
  @ApiNoContentResponse({ description: 'Removed.' })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_ASSIGN)
  @ApiProblemResponse(404, `${WRITE_NOT_FOUND} Also when userId is not an assignee.`)
  @ApiProblemResponse(409, MERGED)
  async remove(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ): Promise<void> {
    scopeAccessOf(req, 'chat.assign');
    await guarded(this.assignees.remove(actorOf(req), id, userId));
  }

  @Post(':userId/transfer')
  @HttpCode(200)
  @RequirePermission('chat.assign')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'transferConversationAssignee',
    summary: 'Replace an assignee by another staff member with the same kind (one transaction).',
  })
  @ApiParam(ID_PARAM)
  @ApiParam(USER_PARAM)
  @ApiBody({ type: TransferAssigneeBodyDto })
  @ApiOkResponse({ type: AssigneeDto })
  @ApiProblemResponse(400, `Invalid body or toUserId = userId (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_ASSIGN)
  @ApiProblemResponse(404, `${WRITE_NOT_FOUND} Also when userId is not an assignee.`)
  @ApiProblemResponse(409, `toUserId: ${EXISTS} ${MERGED}`)
  @ApiProblemResponse(422, `toUserId: ${NOT_ELIGIBLE}`)
  async transfer(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ): Promise<Assignee> {
    scopeAccessOf(req, 'chat.assign');
    return guarded(this.assignees.transfer(actorOf(req), id, userId, req.body as unknown));
  }
}
