// S4-05d; US-BKG-02; permissions.md §7.2 item 3. Booking settings of a branch (lead time, step,
// opening hours, closing days): booking.settings over :branchId (403 / 404). no-store.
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
import { BranchSettingsService } from './branch-settings.service.js';

const HM = { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' } as const;
const SCALARS = {
  lead: { type: 'integer', minimum: 0, maximum: 10080, description: 'Below maxAdvanceDays days.' },
  advance: { type: 'integer', minimum: 1, maximum: 90 },
  step: { type: 'integer', enum: [...shared.BOOKING_SLOT_STEPS] },
} as const;
export class OpeningIntervalDto {
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 7, description: 'ISO, 1 = Monday.' })
  weekday!: number;
  @ApiProperty(HM) opensAt!: string;
  @ApiProperty(HM) closesAt!: string;
}
export class ClosureDto {
  @ApiProperty({ type: String, pattern: '^\\d{4}-\\d{2}-\\d{2}$' }) date!: string;
  @ApiProperty({ type: String, maxLength: 200, nullable: true }) reason!: string | null;
}
export class BranchBookingSettingsDto {
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ type: 'integer', minimum: 0, description: '0: no settings saved yet.' })
  version!: number;
  @ApiProperty(SCALARS.lead) minLeadMinutes!: number;
  @ApiProperty(SCALARS.advance) maxAdvanceDays!: number;
  @ApiProperty(SCALARS.step) slotStepMinutes!: number;
  @ApiProperty({ type: Boolean }) useShifts!: boolean;
  @ApiProperty({ type: [OpeningIntervalDto], maxItems: 14 }) openingHours!: OpeningIntervalDto[];
  @ApiProperty({ type: [ClosureDto], maxItems: shared.BOOKING_CLOSURES_MAX })
  closures!: ClosureDto[];
}
export class PutBranchBookingSettingsBodyDto {
  @ApiProperty({ type: 'integer', minimum: 0, description: 'Version last read (0: none yet).' })
  version!: number;
  @ApiProperty(SCALARS.lead) minLeadMinutes!: number;
  @ApiProperty(SCALARS.advance) maxAdvanceDays!: number;
  @ApiProperty(SCALARS.step) slotStepMinutes!: number;
  @ApiProperty({ type: Boolean, required: false, description: 'Omit to keep the current value.' })
  useShifts?: boolean;
  @ApiProperty({
    type: [OpeningIntervalDto],
    maxItems: 14,
    description: 'At most 2 non-overlapping ranges per weekday; a day without one is closed.',
  })
  openingHours!: OpeningIntervalDto[];
  @ApiProperty({ type: [ClosureDto], maxItems: shared.BOOKING_CLOSURES_MAX })
  closures!: ClosureDto[];
}

class UncoveredDayDto {
  @ApiProperty({ type: String, format: 'date' }) date!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) missing!: number;
}

class ShiftCoverageDto {
  @ApiProperty({ type: 'integer', enum: [shared.SHIFT_COVERAGE_WINDOW_DAYS] }) windowDays!: number;
  @ApiProperty({ type: String, format: 'date', description: 'Today in Asia/Ho_Chi_Minh.' })
  from!: string;
  @ApiProperty({ type: 'integer', minimum: 0 }) activePerformers!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) performersWithoutShift!: number;
  @ApiProperty({ type: [UncoveredDayDto], maxItems: shared.SHIFT_COVERAGE_WINDOW_DAYS })
  uncoveredDays!: UncoveredDayDto[];
}

export class BranchSetupServiceDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String }) name!: string;
}

export class BranchSetupItemDto {
  @ApiProperty({ enum: [...shared.BOOKING_SETUP_GAP_CODES] })
  code!: shared.BookingSetupGap['code'];
  @ApiProperty({ enum: [...shared.BOOKING_RESOURCE_KIND_CODES], nullable: true })
  resourceKind!: (typeof shared.BOOKING_RESOURCE_KIND_CODES)[number] | null;
  @ApiProperty({ type: [BranchSetupServiceDto] }) services!: BranchSetupServiceDto[];
}

export class BranchSetupChecklistDto {
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ type: [BranchSetupItemDto] }) items!: BranchSetupItemDto[];
}

const branchParam = { name: 'branchId', schema: { type: 'string', format: 'uuid' } } as const;
const NO_SETTINGS = 'Missing booking.settings (PERMISSION_DENIED).';
const MISSING = `Branch archived or not covered, another tenant's or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;

@ApiTags('booking')
@Controller('branches/:branchId/booking-settings')
export class BranchSettingsController {
  constructor(@Inject(BranchSettingsService) private readonly svc: BranchSettingsService) {}

  @Get()
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getBranchBookingSettings',
    summary: 'Defaults with version 0 until first saved.',
  })
  @ApiParam(branchParam)
  @ApiOkResponse({ type: BranchBookingSettingsDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, MISSING)
  async get(@Req() req: Request, @Param('branchId') branchId: string) {
    scopeAccessOf(req, 'booking.settings');
    return guarded(this.svc.get(actorOf(req), branchId));
  }

  @Get('shift-coverage')
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getBranchShiftCoverage',
    summary: 'Shift coverage gaps for active performers over the next 14 days, including today.',
  })
  @ApiParam(branchParam)
  @ApiOkResponse({ type: ShiftCoverageDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, MISSING)
  async coverage(@Req() req: Request, @Param('branchId') branchId: string) {
    scopeAccessOf(req, 'booking.settings');
    return guarded(this.svc.coverage(actorOf(req), branchId));
  }

  @Get('checklist')
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getBranchSetupChecklist',
    summary: 'Missing branch setup required to offer available booking slots.',
  })
  @ApiParam(branchParam)
  @ApiOkResponse({ type: BranchSetupChecklistDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, MISSING)
  async checklist(@Req() req: Request, @Param('branchId') branchId: string) {
    scopeAccessOf(req, 'booking.settings');
    return guarded(this.svc.checklist(actorOf(req), branchId));
  }

  @Put()
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'putBranchBookingSettings',
    summary: 'Replaces settings, opening hours and closures; optimistic `version`.',
  })
  @ApiParam(branchParam)
  @ApiBody({ type: PutBranchBookingSettingsBodyDto })
  @ApiOkResponse({ type: BranchBookingSettingsDto })
  @ApiProblemResponse(400, `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(409, `Stale version (${shared.BOOKING_CONFIG_ERROR_CODES.VERSION_CONFLICT}).`)
  @ApiProblemResponse(
    422,
    `Overlapping opening hours (${shared.BOOKING_CONFIG_ERROR_CODES.OPENING_HOURS_OVERLAP}).`,
  )
  async put(@Req() req: Request, @Param('branchId') branchId: string) {
    scopeAccessOf(req, 'booking.settings');
    return guarded(this.svc.put(actorOf(req), branchId, req.body as unknown, auditContextOf(req)));
  }
}
