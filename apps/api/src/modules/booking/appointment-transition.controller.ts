import { AppointmentSpaTransitionService } from './appointment-spa-transition.service.js';
import { Body, Controller, Header, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { AppointmentWriteResultDto } from './appointment-write-dto.js';
import {
  SpaVersionDto,
  CancelAppointmentDto,
  CompleteAppointmentDto,
  CompleteAppointmentResultDto,
  ConfirmAppointmentDto,
  RejectAppointmentDto,
  ProposeAppointmentDto,
  ProposeAppointmentResultDto,
} from './appointment-transition-dto.js';
import { AppointmentTransitionService } from './appointment-transition.service.js';
@ApiTags('booking')
@Controller('appointments')
export class AppointmentTransitionController {
  constructor(
    private readonly service: AppointmentTransitionService,
    private readonly spa: AppointmentSpaTransitionService,
  ) {}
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
  @ApiProblemResponse(
    409,
    'INVALID_TRANSITION, INVALID_STATE, VERSION_CONFLICT, SLOT_TAKEN or PERFORMER_OFF_SHIFT.',
  )
  @ApiProblemResponse(
    422,
    'Invalid body, RESOURCE_REQUIRED, PERFORMER_NOT_QUALIFIED or START_NOT_ON_STEP.',
  )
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
  @ApiProblemResponse(
    409,
    'INVALID_TRANSITION, VERSION_CONFLICT, SLOT_TAKEN or PERFORMER_OFF_SHIFT.',
  )
  @ApiProblemResponse(422, 'Invalid body, proposal time or START_NOT_ON_STEP.')
  propose(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    // Same origin rule as booking links: TenantMiddleware accepted this Host and SameOriginGuard
    // checked it; the protocol follows the TRUST_PROXY policy, never a forwarded host.
    const origin = new URL(`${req.protocol}://${req.headers.host!}`);
    origin.hostname = origin.hostname.replace(/\.$/, '');
    return guarded(
      this.service.propose(actorOf(req), id, body, origin.origin, auditContextOf(req)),
    );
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
  @Post(':id/check-in')
  @Authenticated()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'checkInAppointment' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: SpaVersionDto })
  @ApiOkResponse({ type: AppointmentWriteResultDto })
  @ApiProblemResponse(403, 'Missing action permission.')
  @ApiProblemResponse(404, 'Appointment outside scope.')
  @ApiProblemResponse(409, 'INVALID_TRANSITION, VERSION_CONFLICT or NOT_STARTED.')
  @ApiProblemResponse(422, 'Invalid body.')
  checkIn(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return guarded(this.spa.checkIn(actorOf(req), id, body, auditContextOf(req)));
  }
  @Post(':id/start')
  @Authenticated()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'startAppointment' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: SpaVersionDto })
  @ApiOkResponse({ type: AppointmentWriteResultDto })
  @ApiProblemResponse(403, 'Missing action permission.')
  @ApiProblemResponse(404, 'Appointment outside scope.')
  @ApiProblemResponse(409, 'INVALID_TRANSITION, VERSION_CONFLICT or NOT_STARTED.')
  @ApiProblemResponse(422, 'Invalid body.')
  start(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return guarded(this.spa.start(actorOf(req), id, body, auditContextOf(req)));
  }
  @Post(':id/complete')
  @Authenticated()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'completeAppointment' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: CompleteAppointmentDto })
  @ApiOkResponse({ type: CompleteAppointmentResultDto })
  @ApiProblemResponse(403, 'Missing action permission.')
  @ApiProblemResponse(404, 'Appointment outside scope.')
  @ApiProblemResponse(409, 'INVALID_TRANSITION, VERSION_CONFLICT or NOT_STARTED.')
  @ApiProblemResponse(422, 'Invalid body.')
  complete(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return guarded(this.spa.complete(actorOf(req), id, body, auditContextOf(req)));
  }
  @Post(':id/cancel')
  @Authenticated()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'cancelAppointment' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: CancelAppointmentDto })
  @ApiOkResponse({ type: AppointmentWriteResultDto })
  @ApiProblemResponse(403, 'Missing action permission.')
  @ApiProblemResponse(404, 'Appointment outside scope.')
  @ApiProblemResponse(409, 'INVALID_TRANSITION, VERSION_CONFLICT or NOT_STARTED.')
  @ApiProblemResponse(422, 'Invalid body.')
  cancel(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return guarded(this.spa.cancel(actorOf(req), id, body, auditContextOf(req)));
  }
  @Post(':id/no-show')
  @Authenticated()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'noShowAppointment' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: SpaVersionDto })
  @ApiOkResponse({ type: AppointmentWriteResultDto })
  @ApiProblemResponse(403, 'Missing action permission.')
  @ApiProblemResponse(404, 'Appointment outside scope.')
  @ApiProblemResponse(409, 'INVALID_TRANSITION, VERSION_CONFLICT or NOT_STARTED.')
  @ApiProblemResponse(422, 'Invalid body.')
  noShow(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return guarded(this.spa.noShow(actorOf(req), id, body, auditContextOf(req)));
  }
}
