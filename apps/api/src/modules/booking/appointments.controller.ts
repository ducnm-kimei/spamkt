import { Controller, Get, Header, Param, Query, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { actorOf } from '../auth/me-sessions.controller.js';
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
  @ApiOkResponse({ type: AppointmentListDto })
  @ApiProblemResponse(403, 'Missing appointment.view.')
  async list(@Req() req: Request, @Query() query: Record<string, unknown>) {
    return guarded(this.service.list(actorOf(req), query));
  }
  @Get('pending-count')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'countPendingAppointments' })
  @ApiOkResponse({ schema: { type: 'object', properties: { count: { type: 'integer' } } } })
  async pendingCount(@Req() req: Request) {
    return guarded(this.service.pendingCount(actorOf(req)));
  }
  @Get(':id')
  @Authenticated()
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: AppointmentDetailDto })
  async detail(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.service.detail(actorOf(req), id));
  }
}
export const APPOINTMENT_MODELS = {
  AppointmentDto,
  AppointmentHistoryDto,
  AppointmentListDto,
  AppointmentDetailDto,
};
