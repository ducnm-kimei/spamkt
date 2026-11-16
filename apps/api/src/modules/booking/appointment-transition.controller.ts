import { Body, Controller, Header, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { AppointmentWriteResultDto } from './appointment-write-dto.js';
import {
  ConfirmAppointmentDto,
  RejectAppointmentDto,
  ProposeAppointmentDto,
  ProposeAppointmentResultDto,
} from './appointment-transition-dto.js';
import { AppointmentTransitionService } from './appointment-transition.service.js';
@ApiTags('booking')
@Controller('appointments')
export class AppointmentTransitionController {
  constructor(private readonly service: AppointmentTransitionService) {}
  @Post(':id/confirm')
  @Authenticated()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'confirmAppointment' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: ConfirmAppointmentDto })
  @ApiOkResponse({ type: AppointmentWriteResultDto })
  @ApiProblemResponse(403, 'Missing appointment.approve.')
  @ApiProblemResponse(404, 'Appointment outside scope.')
  @ApiProblemResponse(409, 'INVALID_TRANSITION, INVALID_STATE, VERSION_CONFLICT or SLOT_TAKEN.')
  @ApiProblemResponse(422, 'Invalid body, RESOURCE_REQUIRED or PERFORMER_NOT_QUALIFIED.')
  confirm(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return guarded(this.service.confirm(actorOf(req), id, body, auditContextOf(req)));
  }
  @Post(':id/propose')
  @Authenticated()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'proposeAppointment' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: ProposeAppointmentDto })
  @ApiOkResponse({ type: ProposeAppointmentResultDto })
  @ApiProblemResponse(403, 'Missing appointment.approve.')
  @ApiProblemResponse(404, 'Appointment outside scope.')
  @ApiProblemResponse(409, 'INVALID_TRANSITION, VERSION_CONFLICT or SLOT_TAKEN.')
  @ApiProblemResponse(422, 'Invalid body or proposal time.')
  propose(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return guarded(this.service.propose(actorOf(req), id, body, auditContextOf(req)));
  }
  @Post(':id/reject')
  @Authenticated()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'rejectAppointment' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: RejectAppointmentDto })
  @ApiOkResponse({ type: AppointmentWriteResultDto })
  @ApiProblemResponse(403, 'Missing appointment.approve.')
  @ApiProblemResponse(404, 'Appointment outside scope.')
  @ApiProblemResponse(409, 'INVALID_TRANSITION or VERSION_CONFLICT.')
  @ApiProblemResponse(422, 'Invalid body.')
  reject(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return guarded(this.service.reject(actorOf(req), id, body, auditContextOf(req)));
  }
}
