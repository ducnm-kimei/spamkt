// S36-02c: the customer's side of a call (permissions.md §7.15). Session cookie only, never the staff
// JWT: the tenant comes from the Host and the customer from the session; an id in the path or body is
// only a target. Another customer's or tenant's call is a 404.
import { Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import {
  customerCallSchema,
  customerCallSessionSchema,
  customerCurrentCallSchema,
  startCallBodySchema,
  startedCallSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded, uuidParam } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Public } from '../../platform/security/route-access.js';
import { CustomerSession, customerPrincipalOf } from '../portal/auth/customer-session.guard.js';
import { CallService } from './call.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as unknown as SchemaObject;

@ApiTags('portal-calls')
@Controller('portal/me/calls')
export class PortalCallController {
  constructor(@Inject(CallService) private readonly calls: CallService) {}

  // Before ':id': the first matching route wins.
  @Get('current')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalCurrentCall',
    summary: 'The signed-in customer’s open call, if any.',
  })
  @ApiOkResponse({ schema: schema(customerCurrentCallSchema) })
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  current(@Req() req: Request) {
    return guarded(this.calls.current(customerPrincipalOf(req)!));
  }

  @Get(':id')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalGetCall',
    summary: 'One of the customer’s own calls, also after it closed.',
  })
  @ApiOkResponse({ schema: schema(customerCallSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'NOT_FOUND, PORTAL_UNAVAILABLE')
  get(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.calls.get(customerPrincipalOf(req)!, uuidParam(id)));
  }

  @Post()
  @Public()
  @CustomerSession()
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalStartCall',
    summary:
      'Call the branch the customer picked; a call they left open is closed first. With a full queue the answer is a callback without a token.',
  })
  @ApiBody({ schema: schema(startCallBodySchema) })
  @ApiCreatedResponse({ schema: schema(startedCallSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'NOT_FOUND, PORTAL_UNAVAILABLE')
  @ApiProblemResponse(409, 'CALL_NOT_RINGING')
  @ApiProblemResponse(429, 'CALL_RATE_LIMITED')
  @ApiProblemResponse(503, 'CALL_UNAVAILABLE')
  start(@Req() req: Request, @Body() body: unknown) {
    return guarded(this.calls.start(customerPrincipalOf(req)!, body));
  }

  @Post(':id/accept')
  @Public()
  @CustomerSession()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalAcceptCall',
    summary:
      'Answer a ringing call from the spa, or get a new token for one’s own active call. A closed call never gives a token.',
  })
  @ApiOkResponse({ schema: schema(customerCallSessionSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'NOT_FOUND, PORTAL_UNAVAILABLE')
  @ApiProblemResponse(409, 'CALL_NOT_RINGING')
  @ApiProblemResponse(503, 'CALL_UNAVAILABLE')
  accept(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.calls.customerAccept(customerPrincipalOf(req)!, uuidParam(id)));
  }

  @Post(':id/end')
  @Public()
  @CustomerSession()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalEndCall',
    summary: 'Cancel, decline or hang up one of the customer’s own calls (idempotent).',
  })
  @ApiNoContentResponse({ description: 'Closed.' })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'NOT_FOUND, PORTAL_UNAVAILABLE')
  end(@Req() req: Request, @Param('id') id: string): Promise<void> {
    return guarded(this.calls.customerEnd(customerPrincipalOf(req)!, uuidParam(id)));
  }
}
