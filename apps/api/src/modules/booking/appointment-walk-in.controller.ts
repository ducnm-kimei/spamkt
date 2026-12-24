import {
  Body,
  Controller,
  Header,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { AppointmentWalkInService } from './appointment-walk-in.service.js';
import { AppointmentWriteResultDto, CreateWalkInDto } from './appointment-write-dto.js';

@ApiTags('booking')
@Controller('customers/:id/walk-in')
export class AppointmentWalkInController {
  constructor(
    @Inject(AppointmentWalkInService) private readonly service: AppointmentWalkInService,
  ) {}

  @Post()
  @HttpCode(200)
  @RequirePermission('appointment.create')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createCustomerWalkIn' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 64 },
  })
  @ApiBody({ type: CreateWalkInDto })
  @ApiOkResponse({ type: AppointmentWriteResultDto })
  @ApiProblemResponse(
    403,
    'Missing appointment.create, customer.view or branch appointment.approve; a package line also needs customer.package and a plan with the customer app.',
  )
  @ApiProblemResponse(404, 'Customer, branch or package line outside scope, or malformed id.')
  @ApiProblemResponse(
    409,
    'SLOT_TAKEN, OUTSIDE_OPENING_HOURS, PERFORMER_OFF_SHIFT, PACKAGE_NOT_ACTIVE or PACKAGE_EXHAUSTED.',
  )
  @ApiProblemResponse(
    422,
    'Invalid body or key, OVERLAP_OVERRIDE_DISABLED, IDEMPOTENCY_KEY_REUSED, PERFORMER_NOT_QUALIFIED, RESOURCE_REQUIRED or BRANCH_UNAVAILABLE.',
  )
  create(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
  ) {
    return guarded(
      this.service.createForCustomer(actorOf(req), id, body, key, auditContextOf(req)),
    );
  }
}
