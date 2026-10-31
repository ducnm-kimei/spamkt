// POST /api/users (S1-13f; US-TEN-01). user.manage; strict body; 201 with the created staff
// projection plus the one-time activation link (no-store). The link origin is validated BEFORE
// anything is created (a misconfigured proxy is a 503 with no user), the token lives only in the
// fragment of the response link. StaffCreateService owns every authorization, quota and audit rule.
import { Body, Controller, Header, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { ApiBody, ApiCreatedResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  STAFF_ERROR_CODES,
  type StaffCreateResponse,
  staffCreateRequestSchema,
  staffCreateResponseSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { ROLE_ESCALATION } from '../auth/account-access.repository.js';
import { credentialLinkBuilder } from '../auth/credential-token.controller.js';
import { actorOf, auditContextOf, guarded } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { StaffCreateRequestDto, StaffCreateResponseDto } from './staff.dto.js';
import { StaffCreateService } from './staff-create.service.js';
import { findStaff } from './staff-read.repository.js';

@ApiTags('users')
@Controller('users')
export class StaffCreateController {
  constructor(@Inject(StaffCreateService) private readonly staff: StaffCreateService) {}

  @Post()
  @RequirePermission('user.manage')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'createUser',
    summary: 'Invite a staff member (invited, no password) and issue the one-time activation link.',
  })
  @ApiBody({ type: StaffCreateRequestDto })
  @ApiCreatedResponse({ type: StaffCreateResponseDto, description: 'The link is shown once.' })
  @ApiProblemResponse(400, `Not a creation body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, `Not signed in (${AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED}).`)
  @ApiProblemResponse(
    403,
    `Missing user.manage (PERMISSION_DENIED), or a role/location beyond the creator (${ROLE_ESCALATION}).`,
  )
  @ApiProblemResponse(
    404,
    `A branch or role outside the scope, or of another tenant (${API_ERROR_CODES.NOT_FOUND}).`,
  )
  @ApiProblemResponse(
    409,
    `${STAFF_ERROR_CODES.USER_IDENTIFIER_TAKEN}, ${STAFF_ERROR_CODES.USER_QUOTA_EXCEEDED} or ${STAFF_ERROR_CODES.SUBSCRIPTION_MISSING}.`,
  )
  @ApiProblemResponse(503, `Unavailable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}).`)
  async create(@Req() req: Request, @Body() body: unknown): Promise<StaffCreateResponse> {
    const parsed = staffCreateRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const actor = actorOf(req);
    // Before the transaction: a deployment fault must not create the user.
    const build = credentialLinkBuilder(req, 'activation');
    const created = await guarded(this.staff.create(actor, parsed.data, auditContextOf(req)));
    const access = scopeAccessOf(req, 'user.manage');
    const user = await guarded(
      withTenant(actor.tenantId, (tx) => findStaff(tx, access, created.userId)),
    );
    if (user === undefined) throw new AppException(500, API_ERROR_CODES.INTERNAL_ERROR);
    return staffCreateResponseSchema.parse({ user, activation: build(created.activation) });
  }
}
