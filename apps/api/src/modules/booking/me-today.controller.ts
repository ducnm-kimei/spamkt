import { Controller, Get, Header, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { MeTodayDto } from './me-today-dto.js';
import { MeTodayService } from './me-today.service.js';

@ApiTags('me')
@Controller('me/today')
export class MeTodayController {
  constructor(private readonly service: MeTodayService) {}

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getMyToday' })
  @ApiOkResponse({ type: MeTodayDto })
  @ApiProblemResponse(403, 'Missing appointment.view or shift.view.')
  today(@Req() req: Request) {
    return guarded(this.service.today(actorOf(req), auditContextOf(req)));
  }
}
