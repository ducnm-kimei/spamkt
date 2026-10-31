// POST /api/users (S1-13f; US-TEN-01). user.manage; strict body; 201 with the created staff
// projection plus the one-time activation link (no-store). The link origin is validated BEFORE
// anything is created (a misconfigured proxy is a 503 with no user), the token lives only in the
// fragment of the response link. StaffCreateService owns every authorization, quota and audit rule.
import { Body, Controller, Header, HttpCode, Inject, Logger, Post, Req } from '@nestjs/common';
import { ApiBody, ApiCreatedResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  STAFF_ERROR_CODES,
  type Staff,
  type StaffCreateRequest,
  type StaffCreateResponse,
  staffCreateRequestSchema,
  staffCreateResponseSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { ROLE_ESCALATION } from '../auth/account-access.repository.js';
import { credentialLinkBuilder } from '../auth/credential-link.http.js';
import { actorOf, auditContextOf, guarded } from '../auth/me-sessions.controller.js';
import { StaffCreateRequestDto, StaffCreateResponseDto } from './staff.dto.js';
import { StaffCreateService } from './staff-create.service.js';

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

/** What the creation result alone proves (no read): the normalized identifiers, status invited. */
function minimalStaff(id: string, input: StaffCreateRequest, createdAt: Date): Staff {
  return {
    id,
    fullName: input.fullName,
    phone: input.phone ?? null,
    email: input.email ?? null,
    status: 'invited',
    lastLoginAt: null,
    createdAt: createdAt.toISOString(),
    memberships: [],
    hasHiddenMemberships: input.assignments.length > 0,
  };
}

@ApiTags('users')
@Controller('users')
export class StaffCreateController {
  private readonly log = new Logger(StaffCreateController.name);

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
  @ApiProblemResponse(
    400,
    `Not a creation body (${API_ERROR_CODES.BAD_REQUEST}), a repeated location or a malformed set (INVALID_ASSIGNMENTS), or the owner role on a branch (OWNER_ROLE_CHAIN_WIDE_ONLY).`,
  )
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
    // Nothing fallible runs between the commit and the response: the link is built first, and a
    // failed read-back degrades to a projection built from the creation result (still 201).
    const activation = build(created.activation);
    const user = await this.staff.readCreated(actor.tenantId, created.userId).catch((error) => {
      this.log.warn(`created user read-back failed (${errorName(error)}); minimal projection`);
      return undefined;
    });
    const full = staffCreateResponseSchema.safeParse({ user, activation });
    if (full.success) return full.data;
    return staffCreateResponseSchema.parse({
      user: minimalStaff(created.userId, parsed.data, created.createdAt),
      activation,
    });
  }
}
