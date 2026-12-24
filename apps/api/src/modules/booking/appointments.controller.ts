import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import {
  AFFECTED_REASONS,
  APPOINTMENT_STATUSES,
  type AffectedAppointmentItem,
  type AffectedAppointmentsResponse,
} from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import {
  AppointmentDetailDto,
  AppointmentDto,
  AppointmentAvailabilityDto,
  AppointmentAvailabilityNowDto,
  AppointmentAvailabilityPerformerDto,
  AppointmentAvailabilitySlotDto,
  AppointmentAvailabilityStaffDto,
  AppointmentHistoryDto,
  AppointmentListDto,
} from './appointment-dto.js';
import { AppointmentWriteService } from './appointment-write.service.js';
import {
  CreateAppointmentDto,
  UpdateAppointmentDto,
  AppointmentWriteResultDto,
} from './appointment-write-dto.js';
import { AppointmentsService } from './appointments.service.js';

class AffectedAppointmentItemDto implements AffectedAppointmentItem {
  @ApiProperty({ format: 'uuid' }) appointmentId!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'uuid' }) performerUserId!: string;
  @ApiProperty({ enum: APPOINTMENT_STATUSES }) status!: AffectedAppointmentItem['status'];
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
  @ApiProperty({ format: 'date-time' }) blockedUntil!: string;
  @ApiProperty({ enum: AFFECTED_REASONS }) reason!: AffectedAppointmentItem['reason'];
}

class AffectedAppointmentsResponseDto implements AffectedAppointmentsResponse {
  @ApiProperty({ type: [AffectedAppointmentItemDto] }) items!: AffectedAppointmentItemDto[];
  @ApiProperty({ type: 'integer' }) count!: number;
  @ApiProperty() truncated!: boolean;
}

@ApiTags('booking')
@Controller('appointments')
export class AppointmentsController {
  constructor(
    private readonly service: AppointmentsService,
    private readonly writes: AppointmentWriteService,
  ) {}
  @Post()
  @Authenticated()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createAppointment' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 64 },
  })
  @ApiBody({ type: CreateAppointmentDto })
  @ApiOkResponse({ type: AppointmentWriteResultDto })
  @ApiProblemResponse(403, 'Missing create or branch approval for confirmed.')
  @ApiProblemResponse(404, 'Customer or branch outside scope.')
  @ApiProblemResponse(409, 'SLOT_TAKEN or PERFORMER_OFF_SHIFT.')
  @ApiProblemResponse(
    422,
    'Invalid body, key or confirmed allocation, or START_NOT_ON_STEP (start not on the branch step, or has seconds).',
  )
  create(@Req() req: Request, @Body() body: unknown, @Headers('idempotency-key') key: unknown) {
    return guarded(this.writes.create(actorOf(req), body, key, auditContextOf(req)));
  }
  @Patch(':id')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'updateAppointment' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: UpdateAppointmentDto })
  @ApiOkResponse({ type: AppointmentWriteResultDto })
  @ApiProblemResponse(403, 'Missing appointment.approve.')
  @ApiProblemResponse(404, 'Appointment outside branch scope.')
  @ApiProblemResponse(409, 'SLOT_TAKEN, PERFORMER_OFF_SHIFT, INVALID_STATE or VERSION_CONFLICT.')
  @ApiProblemResponse(
    422,
    'Invalid body or allocation, or START_NOT_ON_STEP (start not on the branch step, or has seconds).',
  )
  update(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return guarded(this.writes.update(actorOf(req), id, body, auditContextOf(req)));
  }
  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listAppointments' })
  @ApiQuery({ name: 'from', required: false, format: 'date-time' })
  @ApiQuery({ name: 'to', required: false, format: 'date-time' })
  @ApiQuery({ name: 'status', required: false, isArray: true })
  @ApiQuery({ name: 'branchId', required: false, format: 'uuid' })
  @ApiQuery({ name: 'performerUserId', required: false, format: 'uuid' })
  @ApiQuery({
    name: 'tab',
    required: false,
    enum: ['pending'],
    description: 'Pending has no default time bounds; supplied bounds apply individually.',
  })
  @ApiOkResponse({ type: AppointmentListDto })
  @ApiProblemResponse(403, 'Missing appointment.view.')
  @ApiProblemResponse(
    422,
    'Invalid range; maximum seven days when both bounds apply. Pending has no default time bounds.',
  )
  async list(@Req() req: Request, @Query() query: Record<string, unknown>) {
    return guarded(this.service.list(actorOf(req), query, auditContextOf(req)));
  }
  @Get('pending-count')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'countPendingAppointments' })
  @ApiOkResponse({ schema: { type: 'object', properties: { count: { type: 'integer' } } } })
  @ApiProblemResponse(403, 'Missing appointment.view or appointment.approve.')
  async pendingCount(@Req() req: Request) {
    return guarded(this.service.pendingCount(actorOf(req)));
  }
  @Get('affected')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listAffectedAppointments' })
  @ApiQuery({ name: 'branchId', type: String, format: 'uuid', required: false })
  @ApiQuery({ name: 'from', type: String, format: 'date', required: false })
  @ApiQuery({ name: 'to', type: String, format: 'date', required: false })
  @ApiOkResponse({ type: AffectedAppointmentsResponseDto })
  @ApiProblemResponse(403, 'Missing appointment.view or appointment.approve.')
  @ApiProblemResponse(404, 'Branch missing or outside the caller scope.')
  @ApiProblemResponse(422, 'Invalid query or date range.')
  affected(@Req() req: Request, @Query() query: Record<string, unknown>) {
    return guarded(this.service.affected(actorOf(req), query));
  }
  @Get('availability')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listAppointmentAvailability' })
  @ApiQuery({ name: 'branchId', format: 'uuid' })
  @ApiQuery({ name: 'serviceId', format: 'uuid' })
  @ApiQuery({ name: 'date', type: String, format: 'date' })
  @ApiQuery({ name: 'performerUserId', format: 'uuid', required: false })
  @ApiQuery({ name: 'excludeAppointmentId', format: 'uuid', required: false })
  @ApiQuery({ name: 'includeNow', enum: ['true'], required: false })
  @ApiOkResponse({ type: AppointmentAvailabilityDto })
  @ApiProblemResponse(403, 'Missing appointment.create or appointment.approve.')
  @ApiProblemResponse(404, 'Branch outside the caller scope.')
  @ApiProblemResponse(422, 'Invalid availability query.')
  availability(@Req() req: Request, @Query() query: Record<string, unknown>) {
    return guarded(this.service.availability(actorOf(req), query));
  }
  @Get(':id')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: AppointmentDetailDto })
  @ApiProblemResponse(403, 'Missing appointment.view.')
  @ApiProblemResponse(404, 'Missing or outside the appointment scope.')
  async detail(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.service.detail(actorOf(req), id, auditContextOf(req)));
  }
}
export const APPOINTMENT_MODELS = {
  CreateAppointmentDto,
  UpdateAppointmentDto,
  AppointmentWriteResultDto,
  AppointmentDto,
  AppointmentAvailabilityDto,
  AppointmentAvailabilityNowDto,
  AppointmentAvailabilityPerformerDto,
  AppointmentAvailabilitySlotDto,
  AppointmentAvailabilityStaffDto,
  AppointmentHistoryDto,
  AppointmentListDto,
  AppointmentDetailDto,
  AffectedAppointmentItemDto,
  AffectedAppointmentsResponseDto,
};
