import { Controller, Header, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiParam, ApiProperty, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { AppointmentAckService } from './appointment-ack.service.js';

export class AppointmentAckDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'date-time' }) performerAckAt!: string;
}

@ApiTags('booking')
@Controller('appointments')
export class AppointmentAckController {
  constructor(private readonly service: AppointmentAckService) {}

  @Post(':id/ack')
  @Authenticated()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'ackAppointment' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: AppointmentAckDto })
  @ApiProblemResponse(403, 'Missing appointment.view.')
  @ApiProblemResponse(404, 'Appointment outside scope or assigned to another performer.')
  @ApiProblemResponse(409, 'INVALID_STATE.')
  ack(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.service.ack(actorOf(req), id, auditContextOf(req)));
  }
}
