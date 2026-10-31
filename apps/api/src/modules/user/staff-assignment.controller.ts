// PUT /api/users/:id/branch-roles (S1-13h; US-TEN-13). user.manage; strict body. Replaces the
// assignments the caller may manage and keeps every other one of the target (permissions.md §4.3).
import { Body, Controller, Header, Inject, Param, Put, Req } from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  STAFF_ERROR_CODES,
  type Staff,
  staffAssignmentsReplaceRequestSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { ROLE_ESCALATION } from '../auth/account-access.repository.js';
import { actorOf, auditContextOf, guarded, uuidParam } from '../auth/me-sessions.controller.js';
import { StaffAssignmentsReplaceRequestDto, StaffDto } from './staff.dto.js';
import { StaffAssignmentService } from './staff-assignment.service.js';

@ApiTags('users')
@Controller('users')
export class StaffAssignmentController {
  constructor(@Inject(StaffAssignmentService) private readonly roles: StaffAssignmentService) {}

  @Put(':id/branch-roles')
  @RequirePermission('user.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'replaceUserBranchRoles',
    summary:
      'Replace the role assignments the caller may manage; assignments outside that set (other branches, chain-wide unless the caller has all scope, archived branches) are kept.',
  })
  @ApiBody({ type: StaffAssignmentsReplaceRequestDto })
  @ApiOkResponse({ type: StaffDto })
  @ApiProblemResponse(
    400,
    `Not a replacement body or malformed id (${API_ERROR_CODES.BAD_REQUEST}), a repeated location (INVALID_ASSIGNMENTS) or the owner role on a branch (OWNER_ROLE_CHAIN_WIDE_ONLY).`,
  )
  @ApiProblemResponse(401, `Not signed in (${AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED}).`)
  @ApiProblemResponse(
    403,
    `Missing user.manage (PERMISSION_DENIED), or a role/location beyond the caller (${ROLE_ESCALATION}).`,
  )
  @ApiProblemResponse(
    404,
    `The target, a branch or a role outside the caller's scope or tenant (${API_ERROR_CODES.NOT_FOUND}).`,
  )
  @ApiProblemResponse(
    409,
    `${STAFF_ERROR_CODES.LAST_OWNER} (no active owner would remain) or ASSIGNMENTS_CHANGED.`,
  )
  async replace(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<Staff> {
    const userId = uuidParam(id);
    const parsed = staffAssignmentsReplaceRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const actor = actorOf(req);
    const done = await guarded(
      this.roles.replace(actor, userId, parsed.data.assignments, auditContextOf(req)),
    );
    return this.roles.respond(actor.tenantId, actor.userId, done);
  }
}
