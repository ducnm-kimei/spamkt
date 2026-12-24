// S12-03b: the customer portal's Web Push device of the CURRENT session (CLAUDE.md invariants 1, 7).
// Principal only from the session guard (customerPrincipalOf): no id in the path or body. The
// same-origin check of mutating requests is the global SameOriginGuard.
import { Controller, Delete, Get, Header, HttpCode, Inject, Post, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  customerPushStatusSchema,
  pushSubscribeRequestSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { Public } from '../../../platform/security/route-access.js';
import { CustomerSession, customerPrincipalOf } from '../auth/customer-session.guard.js';
import { CustomerPushService } from './customer-push.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as unknown as SchemaObject;

@ApiTags('portal-push')
@Controller('portal')
export class PortalPushController {
  constructor(@Inject(CustomerPushService) private readonly service: CustomerPushService) {}

  @Post('me/push-subscriptions')
  @Public()
  @CustomerSession()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'portalPushSubscribe',
    summary:
      'Register the Web Push device of the current customer session (replaces its endpoint).',
  })
  @ApiBody({ schema: schema(pushSubscribeRequestSchema) })
  @ApiNoContentResponse({ description: 'Registered.' })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(409, 'CONFLICT: a concurrent registration of the same endpoint; retry.')
  async subscribe(@Req() req: Request): Promise<void> {
    const body = pushSubscribeRequestSchema.safeParse(req.body);
    if (!body.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    await guarded(this.service.register(customerPrincipalOf(req)!, body.data));
  }

  @Delete('me/push-subscriptions')
  @Public()
  @CustomerSession()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'portalPushUnsubscribe',
    summary: 'Remove the Web Push device of the current customer session (idempotent).',
  })
  @ApiNoContentResponse({ description: 'Removed (or there was none).' })
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  async unsubscribe(@Req() req: Request): Promise<void> {
    await guarded(this.service.unsubscribe(customerPrincipalOf(req)!));
  }

  @Get('me/push-subscriptions')
  @Public()
  @CustomerSession()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'portalPushStatus',
    summary: 'The VAPID public key and whether the current customer session has a push device.',
  })
  @ApiOkResponse({ schema: schema(customerPushStatusSchema) })
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  status(@Req() req: Request) {
    return guarded(this.service.status(customerPrincipalOf(req)!));
  }
}
