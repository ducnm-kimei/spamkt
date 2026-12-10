import { applyDecorators, Controller, Get, Header, Inject, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { OwnScheduleService } from './own-schedule.service.js';

class MyScheduleSegmentDto {
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
  @ApiProperty({ format: 'date-time' }) endsAt!: string;
}

class MyScheduleDayDto {
  @ApiProperty({ format: 'date' }) date!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ enum: ['exception', 'weekly'] }) source!: 'exception' | 'weekly';
  @ApiProperty({ type: [MyScheduleSegmentDto] }) segments!: MyScheduleSegmentDto[];
}

class MyScheduleTimeOffDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
  @ApiProperty({ format: 'date-time' }) endsAt!: string;
  @ApiProperty() allDay!: boolean;
  @ApiProperty({ enum: ['pending', 'approved', 'rejected'] })
  status!: 'pending' | 'approved' | 'rejected';
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
}

class MyScheduleDto {
  @ApiProperty({ type: [MyScheduleDayDto] }) days!: MyScheduleDayDto[];
  @ApiProperty({ type: [MyScheduleTimeOffDto] }) timeOff!: MyScheduleTimeOffDto[];
}

const problems = () =>
  applyDecorators(
    ApiProblemResponse(400, 'Invalid date range (BAD_REQUEST).'),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(403, 'Missing shift.view (PERMISSION_DENIED).'),
  );

@ApiTags('shift')
@Controller('me/schedule')
export class OwnScheduleController {
  constructor(@Inject(OwnScheduleService) private readonly svc: OwnScheduleService) {}

  @Get()
  @RequirePermission('shift.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getMySchedule' })
  @ApiQuery({ name: 'from', type: String, format: 'date' })
  @ApiQuery({ name: 'to', type: String, format: 'date' })
  @ApiOkResponse({ type: MyScheduleDto })
  @problems()
  schedule(@Req() req: Request) {
    scopeAccessOf(req, 'shift.view');
    return guarded(this.svc.schedule(actorOf(req), req.query as unknown));
  }
}
