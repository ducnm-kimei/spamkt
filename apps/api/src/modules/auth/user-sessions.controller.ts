// Sessions of another user (S1-09f; US-TEN-07; CLAUDE.md invariants 2, 3, 8): /api/users/:id/sessions
// behind @RequirePermission('user.manage'). The caller's permissions and the target's complete
// account coverage are read again inside the service's transaction (authorizeAccountAccess):
// target outside the scope or of another tenant 404, weaker authority 403 ROLE_ESCALATION. The
// session id is always bound to the target user id; DELETE on the collection revokes ALL of them.
import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Query,
  Req,
} from '@nestjs/common';
import { ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  type SessionList,
  type SessionListQuery,
  type SessionSummary,
  sessionListSchema,
  sessionSummarySchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { ROLE_ESCALATION } from './account-access.repository.js';
import {
  actorOf,
  auditContextOf,
  guarded,
  SessionListDto,
  SessionListQueryDocs,
  SessionSummaryDto,
  uuidParam,
} from './me-sessions.controller.js';
import { SessionManagementService } from './session-management.service.js';

const DENIED = `Missing user.manage (PERMISSION_DENIED) or a stronger target (${ROLE_ESCALATION}).`;
const MISSING = `Target outside the complete scope, or of another tenant (${API_ERROR_CODES.NOT_FOUND}).`;

@ApiTags('sessions')
@Controller('users/:id/sessions')
@RequirePermission('user.manage')
export class UserSessionsController {
  constructor(
    @Inject(SessionManagementService) private readonly sessions: SessionManagementService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @SessionListQueryDocs()
  @ApiOperation({ operationId: 'listUserSessions', summary: 'Live sessions of a staff member.' })
  @ApiOkResponse({ type: SessionListDto })
  @ApiProblemResponse(400, `Malformed id, cursor or limit (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, MISSING)
  async list(
    @Req() req: Request,
    @Param('id') id: string,
    @Query() query: unknown,
  ): Promise<SessionList> {
    const page = await guarded(
      this.sessions.listUserSessions(actorOf(req), uuidParam(id), query as SessionListQuery),
    );
    return sessionListSchema.parse(page);
  }

  @Get(':sessionId')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getUserSession', summary: 'One live session of a staff member.' })
  @ApiOkResponse({ type: SessionSummaryDto })
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, MISSING)
  async get(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('sessionId') sessionId: string,
  ): Promise<SessionSummary> {
    const found = await guarded(
      this.sessions.getUserSession(actorOf(req), uuidParam(id), uuidParam(sessionId)),
    );
    return sessionSummarySchema.parse(found);
  }

  @Delete()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'revokeAllUserSessions',
    summary: 'Revoke every session of a staff member.',
  })
  @ApiNoContentResponse({ description: 'Done (also when there was nothing to revoke).' })
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, MISSING)
  async revokeAll(@Req() req: Request, @Param('id') id: string): Promise<void> {
    await guarded(
      this.sessions.revokeAllUserSessions(actorOf(req), uuidParam(id), auditContextOf(req)),
    );
  }

  @Delete(':sessionId')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'revokeUserSession',
    summary: 'Revoke one session of a staff member.',
  })
  @ApiNoContentResponse({ description: 'Revoked (a repeat is also 204).' })
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, MISSING)
  async revoke(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('sessionId') sessionId: string,
  ): Promise<void> {
    await guarded(
      this.sessions.revokeUserSession(
        actorOf(req),
        uuidParam(id),
        uuidParam(sessionId),
        auditContextOf(req),
      ),
    );
  }
}
