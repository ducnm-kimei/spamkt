// S4-05e; US-BKG-03; permissions.md §7.2 item 3. Staff skills of a branch: booking.settings over
// :branchId (403 / 404); no user.manage needed. no-store.
import { Controller, Get, Header, Inject, Param, Put, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { StaffSkillsService } from './staff-skills.service.js';

const STATUS = { enum: [...shared.BOOKING_PERFORMER_STATUSES] };
const IDS = { type: String, isArray: true, format: 'uuid', maxItems: shared.BOOKING_SERVICE_MAX };
export class StaffSkillsEntryDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty({ type: String, description: 'Display name only; no phone or email.' })
  displayName!: string;
  @ApiProperty() isDoctor!: boolean;
  @ApiProperty({ ...STATUS, nullable: true, description: 'null: no performer row yet.' })
  status!: 'active' | 'inactive' | null;
  @ApiProperty(IDS) serviceIds!: string[];
}
export class StaffSkillsListDto {
  @ApiProperty({ type: [StaffSkillsEntryDto] }) items!: StaffSkillsEntryDto[];
}
export class PutStaffSkillsBodyDto {
  @ApiProperty() isDoctor!: boolean;
  @ApiProperty(STATUS) status!: 'active' | 'inactive';
  @ApiProperty({ ...IDS, description: 'Replaces the list; active services, no duplicates.' })
  serviceIds!: string[];
}
export class StaffSkillsResultDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty() isDoctor!: boolean;
  @ApiProperty(STATUS) status!: 'active' | 'inactive';
  @ApiProperty(IDS) serviceIds!: string[];
}

const C = shared.BOOKING_CONFIG_ERROR_CODES;
const uuidParam = (name: string) => ({ name, schema: { type: 'string', format: 'uuid' } }) as const;
const NO_SETTINGS = 'Missing booking.settings (PERMISSION_DENIED).';
const MISSING = `Branch archived or not covered, another tenant's or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;

@ApiTags('booking')
@Controller('branches/:branchId/staff-skills')
export class StaffSkillsController {
  constructor(@Inject(StaffSkillsService) private readonly svc: StaffSkillsService) {}

  @Get()
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listBranchStaffSkills',
    summary: 'Active staff holding a role at the branch (or chain-wide), with their skills.',
  })
  @ApiParam(uuidParam('branchId'))
  @ApiOkResponse({ type: StaffSkillsListDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, MISSING)
  async list(@Req() req: Request, @Param('branchId') branchId: string) {
    scopeAccessOf(req, 'booking.settings');
    return guarded(this.svc.list(actorOf(req), branchId));
  }

  @Put(':userId')
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'putBranchStaffSkills',
    summary: 'Replaces the doctor flag, status and skill list of one staff member.',
  })
  @ApiParam(uuidParam('branchId'))
  @ApiParam(uuidParam('userId'))
  @ApiBody({ type: PutStaffSkillsBodyDto })
  @ApiOkResponse({ type: StaffSkillsResultDto })
  @ApiProblemResponse(400, `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(
    422,
    `Not an active user with a role at the branch (${C.PERFORMER_NOT_ELIGIBLE}); unknown or archived service (${C.SERVICE_NOT_FOUND}); doctor-only service for a non-doctor (${C.PERFORMER_NOT_QUALIFIED}).`,
  )
  async put(
    @Req() req: Request,
    @Param('branchId') branchId: string,
    @Param('userId') userId: string,
  ): Promise<StaffSkillsResultDto> {
    scopeAccessOf(req, 'booking.settings');
    return guarded(
      this.svc.put(actorOf(req), branchId, userId, req.body as unknown, auditContextOf(req)),
    );
  }
}
