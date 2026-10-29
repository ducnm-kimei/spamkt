// Employee disable / enable / login unlock (S1-09g; US-TEN-06, 07; CLAUDE.md invariants 2, 3, 8):
// POST /api/users/:id/{disable,enable,unlock} behind @RequirePermission('user.manage'). Thin
// adapters: UserStatusService re-reads the caller's permissions and the target's complete account
// coverage inside its transaction (target outside the scope or of another tenant 404, weaker
// authority 403 ROLE_ESCALATION) and owns every rule below. All answer 204 and never echo data.
import { Controller, Header, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { API_ERROR_CODES } from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { ROLE_ESCALATION } from './account-access.repository.js';
import { actorOf, auditContextOf, guarded, uuidParam } from './me-sessions.controller.js';
import { UserStatusService } from './user-status.service.js';

const BAD = `Malformed id (${API_ERROR_CODES.BAD_REQUEST}).`;
const DENIED = `Missing user.manage (PERMISSION_DENIED) or a stronger target (${ROLE_ESCALATION}).`;
const MISSING = `Target outside the complete scope, or of another tenant (${API_ERROR_CODES.NOT_FOUND}).`;
const NOT_ACTIVATED = 'USER_NOT_ACTIVATED (invited: activation is a separate flow)';
const SELF = 'SELF_TARGET (disabling or unlocking your own account is refused for everyone)';
const UNCHANGED = 'STATUS_UNCHANGED (already in that status)';

// Owner decision: nobody (owners included) disables or unlocks themselves; refused before any DB work.
function refuseSelf(actorId: string, targetId: string): void {
  if (actorId === targetId) throw new AppException(409, 'SELF_TARGET');
}

@ApiTags('users')
@Controller('users/:id')
@RequirePermission('user.manage')
export class UserSecurityController {
  constructor(@Inject(UserStatusService) private readonly status: UserStatusService) {}

  @Post('disable')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'disableUser',
    summary: 'Disable a staff member: every session is revoked at once.',
  })
  @ApiNoContentResponse({ description: 'Disabled; their access and refresh tokens stop working.' })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(
    409,
    `${SELF}, ${UNCHANGED}, ${NOT_ACTIVATED}, or LAST_OWNER (it would leave no other active owner).`,
  )
  async disable(@Req() req: Request, @Param('id') id: string): Promise<void> {
    const actor = actorOf(req);
    refuseSelf(actor.userId, uuidParam(id));
    await guarded(this.status.disable(actor, uuidParam(id), auditContextOf(req)));
  }

  @Post('enable')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'enableUser',
    summary: 'Re-enable a disabled staff member; old sessions stay revoked (they log in again).',
  })
  @ApiNoContentResponse({ description: 'Enabled.' })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(
    409,
    `${UNCHANGED}, ${NOT_ACTIVATED}, USER_QUOTA_EXCEEDED, or IDENTIFIER_IN_USE ` +
      `(another active user holds the same phone or email).`,
  )
  async enable(@Req() req: Request, @Param('id') id: string): Promise<void> {
    await guarded(this.status.enable(actorOf(req), uuidParam(id), auditContextOf(req)));
  }

  @Post('unlock')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'unlockUserLogin',
    summary: 'Clear the login lock and failed-attempt counters; status and sessions are untouched.',
  })
  @ApiNoContentResponse({ description: 'Unlocked (also when there was nothing to clear).' })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(409, SELF)
  async unlock(@Req() req: Request, @Param('id') id: string): Promise<void> {
    const actor = actorOf(req);
    refuseSelf(actor.userId, uuidParam(id));
    await guarded(this.status.unlock(actor, uuidParam(id), auditContextOf(req)));
  }
}
