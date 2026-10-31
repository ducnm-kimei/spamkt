// PATCH /api/users/:id (S1-13g; US-TEN-01). user.manage; strict body (name, phone, email only).
// StaffProfileService owns the complete-account authorization, identifiers and audit. After the
// commit nothing is fallible: a failed tenant-wide read-back degrades to the stored row.
import { Body, Controller, Header, Inject, Logger, Param, Patch, Req } from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  STAFF_ERROR_CODES,
  type Staff,
  staffSchema,
  staffUpdateRequestSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { ROLE_ESCALATION } from '../auth/account-access.repository.js';
import { actorOf, auditContextOf, guarded, uuidParam } from '../auth/me-sessions.controller.js';
import { StaffDto, StaffUpdateRequestDto } from './staff.dto.js';
import { StaffProfileService } from './staff-profile.service.js';

@ApiTags('users')
@Controller('users')
export class StaffProfileController {
  private readonly log = new Logger(StaffProfileController.name);

  constructor(@Inject(StaffProfileService) private readonly profile: StaffProfileService) {}

  @Patch(':id')
  @RequirePermission('user.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'updateUser',
    summary: 'Edit a staff member name, phone or email (the whole account must be in scope).',
  })
  @ApiBody({ type: StaffUpdateRequestDto })
  @ApiOkResponse({ type: StaffDto })
  @ApiProblemResponse(
    400,
    `Not an update body, malformed id, or no login identifier would remain (${API_ERROR_CODES.BAD_REQUEST}).`,
  )
  @ApiProblemResponse(401, `Not signed in (${AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED}).`)
  @ApiProblemResponse(
    403,
    `Missing user.manage (PERMISSION_DENIED), or a target stronger than the editor (${ROLE_ESCALATION}).`,
  )
  @ApiProblemResponse(
    404,
    `Missing, another tenant, or not every assignment in scope (${API_ERROR_CODES.NOT_FOUND}).`,
  )
  @ApiProblemResponse(409, `${STAFF_ERROR_CODES.USER_IDENTIFIER_TAKEN}.`)
  async update(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<Staff> {
    const userId = uuidParam(id);
    const parsed = staffUpdateRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const actor = actorOf(req);
    const done = await guarded(
      this.profile.update(actor, userId, parsed.data, auditContextOf(req)),
    );
    const user = await this.profile.readUpdated(actor.tenantId, done.userId).catch((error) => {
      this.log.warn(
        `updated user read-back failed (${error instanceof Error ? error.name : 'unknown'})`,
      );
      return undefined;
    });
    const full = staffSchema.safeParse(user);
    if (full.success) return full.data;
    // Degraded: the memberships are not listed, so they are all reported as hidden if any exist.
    const degraded = staffSchema.safeParse({
      id: done.userId,
      ...done.row,
      memberships: [],
      hasHiddenMemberships: done.hasAssignments,
    });
    if (degraded.success) return degraded.data;
    this.log.warn('degraded user projection failed validation; returning the stored row as is');
    return {
      id: done.userId,
      ...done.row,
      memberships: [],
      hasHiddenMemberships: done.hasAssignments,
    };
  }
}
