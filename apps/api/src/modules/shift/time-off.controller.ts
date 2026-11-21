import {
  applyDecorators,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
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
import { Authenticated } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { TimeOffService } from './time-off.service.js';

class CreateTimeOffDto {
  @ApiProperty({ enum: [true, false] }) allDay!: boolean;
  @ApiPropertyOptional({ format: 'uuid' }) userId?: string;
  @ApiPropertyOptional({ maxLength: 500 }) reason?: string;
  @ApiPropertyOptional({ format: 'date-time' }) startsAt?: string;
  @ApiPropertyOptional({ format: 'date-time' }) endsAt?: string;
  @ApiPropertyOptional({ format: 'date' }) fromDate?: string;
  @ApiPropertyOptional({ format: 'date' }) toDate?: string;
}

class CancelTimeOffDto {
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
}

class TimeOffItemDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
  @ApiProperty({ format: 'date-time' }) endsAt!: string;
  @ApiProperty() allDay!: boolean;
  @ApiProperty({ type: String, nullable: true }) reason!: string | null;
  @ApiProperty({ enum: ['pending', 'approved', 'rejected', 'cancelled'] }) status!: string;
  @ApiProperty({ format: 'uuid' }) requestedBy!: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) decidedBy!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) decidedAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) decisionReason!: string | null;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
}

class TimeOffListDto {
  @ApiProperty({ type: [TimeOffItemDto] }) items!: TimeOffItemDto[];
}

const problems = () =>
  applyDecorators(
    ApiProblemResponse(400, 'Invalid body or date range (BAD_REQUEST).'),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(403, 'Missing shift.register or shift.manage.'),
    ApiProblemResponse(404, 'Branch or request outside scope or tenant.'),
    ApiProblemResponse(409, 'TIME_OFF_OVERLAP, VERSION_CONFLICT or INVALID_TRANSITION.'),
    ApiProblemResponse(422, 'TIME_OFF_IN_PAST or PERFORMER_NOT_ELIGIBLE.'),
  );

@ApiTags('shift')
@Controller('branches/:branchId/time-off')
export class TimeOffController {
  constructor(@Inject(TimeOffService) private readonly service: TimeOffService) {}

  @Post()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createTimeOffRequest' })
  @ApiParam({ name: 'branchId', format: 'uuid' })
  @ApiBody({ type: CreateTimeOffDto })
  @ApiCreatedResponse({ type: TimeOffItemDto })
  @problems()
  create(@Req() req: Request, @Param('branchId') branchId: string) {
    return guarded(
      this.service.create(actorOf(req), branchId, req.body as unknown, auditContextOf(req)),
    );
  }

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listTimeOffRequests' })
  @ApiParam({ name: 'branchId', format: 'uuid' })
  @ApiQuery({ name: 'from', type: String, format: 'date' })
  @ApiQuery({ name: 'to', type: String, format: 'date' })
  @ApiQuery({
    name: 'status',
    enum: ['pending', 'approved', 'rejected', 'cancelled'],
    required: false,
  })
  @ApiOkResponse({ type: TimeOffListDto })
  @problems()
  list(@Req() req: Request, @Param('branchId') branchId: string) {
    return guarded(this.service.list(actorOf(req), branchId, req.query as unknown));
  }

  @Post(':id/cancel')
  @Authenticated()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'cancelTimeOffRequest' })
  @ApiParam({ name: 'branchId', format: 'uuid' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: CancelTimeOffDto })
  @ApiOkResponse({ type: TimeOffItemDto })
  @problems()
  cancel(@Req() req: Request, @Param('branchId') branchId: string, @Param('id') id: string) {
    return guarded(
      this.service.cancel(actorOf(req), branchId, id, req.body as unknown, auditContextOf(req)),
    );
  }
}
