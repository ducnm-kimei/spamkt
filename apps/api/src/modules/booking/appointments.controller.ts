import { Controller, Get, Header, Param, Query, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import {
  AppointmentDetailDto,
  AppointmentDto,
  AppointmentHistoryDto,
  AppointmentListDto,
} from './appointment-dto.js';
import { AppointmentsService } from './appointments.service.js';

@ApiTags('booking')
@Controller('appointments')
export class AppointmentsController {
  constructor(private readonly service: AppointmentsService) {}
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
  AppointmentDto,
  AppointmentHistoryDto,
  AppointmentListDto,
  AppointmentDetailDto,
};
