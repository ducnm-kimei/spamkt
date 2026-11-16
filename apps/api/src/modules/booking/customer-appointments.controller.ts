import { Controller, Get, Header, Inject, Param, Query, Req } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { AppointmentDto } from './appointment-dto.js';
import { AppointmentsService } from './appointments.service.js';

export class CustomerAppointmentsPageDto {
  @ApiProperty({ type: [AppointmentDto], maxItems: 50 }) items!: AppointmentDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}

@ApiTags('booking')
@Controller('customers/:id/appointments')
export class CustomerAppointmentsController {
  constructor(@Inject(AppointmentsService) private readonly service: AppointmentsService) {}

  @Get()
  @RequirePermission('customer.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listCustomerAppointments' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiQuery({ name: 'cursor', required: false, type: String, maxLength: 200 })
  @ApiQuery({ name: 'limit', required: false, type: Number, minimum: 1, maximum: 50, default: 20 })
  @ApiOkResponse({ type: CustomerAppointmentsPageDto })
  @ApiProblemResponse(403, 'Missing customer.view or appointment.view.')
  @ApiProblemResponse(404, 'Customer outside scope, another tenant or malformed id.')
  @ApiProblemResponse(422, 'Invalid query or cursor.')
  list(@Req() req: Request, @Param('id') id: string, @Query() query: unknown) {
    return guarded(this.service.listForCustomer(actorOf(req), id, query, auditContextOf(req)));
  }
}
