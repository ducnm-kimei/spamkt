// S5-05b: scoped roster routes. Services reload permissions within the tenant transaction.
import {
  applyDecorators,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiPropertyOptional,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { ShiftService } from './shift.service.js';

class PutShiftDayBodyDto {
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 2147483647 }) version!: number;
  @ApiProperty({ type: [String], format: 'uuid', maxItems: 6 }) templateIds!: string[];
}
class BulkPutShiftsBodyDto {
  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    maxItems: 200,
    description: 'Omit to apply to all eligible branch staff (at most 200).',
  })
  userIds?: string[];
  @ApiProperty({ type: [String], format: 'date', minItems: 1, maxItems: 7 }) dates!: string[];
  @ApiProperty({ type: [String], format: 'uuid', maxItems: 6 }) templateIds!: string[];
}
class ShiftBulkResultDto {
  @ApiProperty({ type: 'integer', minimum: 0 }) appliedCells!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) created!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) removed!: number;
  @ApiProperty({ type: [String], format: 'uuid', maxItems: 200 }) affectedAppointmentIds!: string[];
}
class CopyShiftWeekBodyDto {
  @ApiProperty({ format: 'date', description: 'Monday of the source week.' })
  sourceWeekStart!: string;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 12 }) repeatWeeks!: number;
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Omit to copy all eligible branch staff (at most 200).',
  })
  userId?: string;
}
class ShiftDayResultDto {
  @ApiProperty({ type: 'integer', minimum: 0 }) version!: number;
  @ApiProperty({ type: [String], format: 'uuid', maxItems: 200 }) affectedAppointmentIds!: string[];
}
class SkippedShiftDayDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty({ format: 'date' }) workDate!: string;
  @ApiProperty({ enum: ['already_has_shift'] }) reason!: 'already_has_shift';
}
class ShiftCopyResultDto {
  @ApiProperty({ type: 'integer', minimum: 0 }) created!: number;
  @ApiProperty({ type: [SkippedShiftDayDto] }) skipped!: SkippedShiftDayDto[];
  @ApiProperty({ type: [String], format: 'uuid', maxItems: 200 }) affectedAppointmentIds!: string[];
}
class ShiftDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) templateId!: string | null;
  @ApiProperty({ format: 'date' }) workDate!: string;
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
  @ApiProperty({ format: 'date-time' }) endsAt!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
}
class ShiftPerformerDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty({ minLength: 1 }) displayName!: string;
  @ApiProperty() isDoctor!: boolean;
  @ApiProperty({ description: 'Active service performer at this branch; false for other staff.' })
  isPerformer!: boolean;
}
class ShiftListDto {
  @ApiProperty({ type: [ShiftDto] }) items!: ShiftDto[];
  @ApiProperty({ type: [ShiftPerformerDto], maxItems: 200 }) performers!: ShiftPerformerDto[];
  @ApiProperty() performersTruncated!: boolean;
}
const uuidParam = (name: string) => ({ name, schema: { type: 'string', format: 'uuid' } }) as const;
const problems = () =>
  applyDecorators(
    ApiProblemResponse(
      400,
      'Invalid body, date range (at most 62 days), Monday or repeat count (BAD_REQUEST).',
    ),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(403, 'Missing the route permission (PERMISSION_DENIED).'),
    ApiProblemResponse(
      404,
      'Branch or template missing, outside scope or tenant; malformed path (NOT_FOUND).',
    ),
    ApiProblemResponse(
      409,
      'VERSION_CONFLICT, or tenant-wide SHIFT_OVERLAP with details: {dates: [YYYY-MM-DD]}.',
    ),
    ApiProblemResponse(
      422,
      'PERFORMER_NOT_ELIGIBLE (not an active user with a role at the branch) or TEMPLATE_ARCHIVED.',
    ),
  );

@ApiTags('shift')
@Controller('branches/:branchId/shifts')
export class ShiftController {
  constructor(@Inject(ShiftService) private readonly svc: ShiftService) {}

  @Get()
  @RequirePermission('shift.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listShifts',
    summary: 'List a branch roster; own scope returns only the caller.',
  })
  @ApiParam(uuidParam('branchId'))
  @ApiQuery({ name: 'from', type: String, format: 'date' })
  @ApiQuery({ name: 'to', type: String, format: 'date' })
  @ApiOkResponse({ type: ShiftListDto })
  @problems()
  async list(@Req() req: Request, @Param('branchId') branchId: string): Promise<ShiftListDto> {
    scopeAccessOf(req, 'shift.view');
    return guarded(this.svc.list(actorOf(req), branchId, req.query));
  }

  @Put('bulk')
  @HttpCode(200)
  @RequirePermission('shift.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'bulkPutShifts',
    summary:
      'Replace the shifts of selected (user x date) cells with the chosen templates; no body version, serialized with single writes via the staff lock.',
  })
  @ApiParam(uuidParam('branchId'))
  @ApiBody({ type: BulkPutShiftsBodyDto })
  @ApiOkResponse({ type: ShiftBulkResultDto })
  @problems()
  async bulk(
    @Req() req: Request,
    @Param('branchId') branchId: string,
  ): Promise<ShiftBulkResultDto> {
    scopeAccessOf(req, 'shift.manage');
    return guarded(
      this.svc.bulkPut(actorOf(req), branchId, req.body as unknown, auditContextOf(req)),
    );
  }

  @Put(':userId/:workDate')
  @RequirePermission('shift.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'putShiftDay',
    summary: 'Replace or clear one performer day using its version.',
  })
  @ApiParam(uuidParam('branchId'))
  @ApiParam(uuidParam('userId'))
  @ApiParam({ name: 'workDate', schema: { type: 'string', format: 'date' } })
  @ApiBody({ type: PutShiftDayBodyDto })
  @ApiOkResponse({ type: ShiftDayResultDto })
  @problems()
  async put(
    @Req() req: Request,
    @Param('branchId') branchId: string,
    @Param('userId') userId: string,
    @Param('workDate') workDate: string,
  ): Promise<ShiftDayResultDto> {
    scopeAccessOf(req, 'shift.manage');
    return guarded(
      this.svc.setDay(
        actorOf(req),
        branchId,
        userId,
        workDate,
        req.body as unknown,
        auditContextOf(req),
      ),
    );
  }

  @Post('copy-week')
  @HttpCode(200)
  @RequirePermission('shift.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'copyShiftWeek',
    summary: 'Repeat the source week, skipping occupied dates across the tenant.',
  })
  @ApiParam(uuidParam('branchId'))
  @ApiBody({ type: CopyShiftWeekBodyDto })
  @ApiOkResponse({ type: ShiftCopyResultDto })
  @problems()
  async copy(
    @Req() req: Request,
    @Param('branchId') branchId: string,
  ): Promise<ShiftCopyResultDto> {
    scopeAccessOf(req, 'shift.manage');
    return guarded(
      this.svc.copyWeek(actorOf(req), branchId, req.body as unknown, auditContextOf(req)),
    );
  }
}
