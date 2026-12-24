// S12-01c: customer portal booking routes (session cookie only, never the staff JWT). The tenant
// comes from the Host and the customer from the session; ids in the path or body are only targets
// that must belong to that customer. There is deliberately no cancel route.
import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import {
  PORTAL_APPOINTMENT_TABS,
  portalAcceptProposalBodySchema,
  portalAcceptProposalResponseSchema,
  portalAppointmentListSchema,
  portalAppointmentSchema,
  portalBookingRequestBodySchema,
  portalHoldBodySchema,
  portalHoldResponseSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { Public } from '../../../platform/security/route-access.js';
import { CustomerSession, customerPrincipalOf } from '../auth/customer-session.guard.js';
import { PortalBookingService } from './portal-booking.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as unknown as SchemaObject;

@ApiTags('portal-booking')
@Controller('portal/me')
export class PortalBookingController {
  constructor(@Inject(PortalBookingService) private readonly service: PortalBookingService) {}

  @Post('holds')
  @Public()
  @CustomerSession()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalHoldCreate',
    summary: 'Hold a slot for 15 minutes for the signed-in customer (replaces their earlier hold).',
  })
  @ApiBody({ schema: schema(portalHoldBodySchema) })
  @ApiOkResponse({ schema: schema(portalHoldResponseSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'NOT_FOUND (branch or service not published), PORTAL_UNAVAILABLE')
  @ApiProblemResponse(409, 'SLOT_TAKEN, TOO_MANY_PENDING')
  @ApiProblemResponse(422, 'START_NOT_ON_STEP')
  hold(@Req() req: Request, @Body() body: unknown) {
    return guarded(this.service.hold(customerPrincipalOf(req)!, body));
  }

  @Post('appointments')
  @Public()
  @CustomerSession()
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalAppointmentCreate',
    summary:
      'Turn the customer hold into a pending appointment request; a repeated Idempotency-Key replays the first result.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 64 },
  })
  @ApiBody({ schema: schema(portalBookingRequestBodySchema) })
  @ApiCreatedResponse({ schema: schema(portalAppointmentSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'NOT_FOUND (service no longer published), PORTAL_UNAVAILABLE')
  @ApiProblemResponse(409, 'HOLD_EXPIRED, SLOT_TAKEN, TOO_MANY_PENDING')
  @ApiProblemResponse(422, 'START_NOT_ON_STEP')
  request(@Req() req: Request, @Body() body: unknown, @Headers('idempotency-key') key: unknown) {
    return guarded(this.service.request(customerPrincipalOf(req)!, body, key));
  }

  @Get('appointments')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalAppointmentList',
    summary:
      'The signed-in customer appointments: upcoming (oldest first) or history (newest first).',
  })
  @ApiQuery({ name: 'tab', required: false, enum: [...PORTAL_APPOINTMENT_TABS] })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOkResponse({ schema: schema(portalAppointmentListSchema) })
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(422, 'BAD_REQUEST (query or cursor)')
  list(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.service.list(customerPrincipalOf(req)!, query));
  }

  @Get('appointments/:id')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalAppointmentGet',
    summary: 'One of the signed-in customer appointments (404 for anyone else).',
  })
  @ApiOkResponse({ schema: schema(portalAppointmentSchema) })
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'NOT_FOUND, PORTAL_UNAVAILABLE')
  get(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.service.get(customerPrincipalOf(req)!, id));
  }

  @Post('appointments/:id/accept-proposal')
  @Public()
  @CustomerSession()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalAppointmentAcceptProposal',
    summary: 'Accept the staff proposed time of an own appointment (optimistic lock on version).',
  })
  @ApiBody({ schema: schema(portalAcceptProposalBodySchema) })
  @ApiOkResponse({ schema: schema(portalAcceptProposalResponseSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'NOT_FOUND, PORTAL_UNAVAILABLE')
  @ApiProblemResponse(409, 'VERSION_CONFLICT, PROPOSAL_EXPIRED, SLOT_TAKEN')
  @ApiProblemResponse(422, 'START_NOT_ON_STEP')
  accept(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return guarded(this.service.accept(customerPrincipalOf(req)!, id, body));
  }
}
