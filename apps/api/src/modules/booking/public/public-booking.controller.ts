import { Controller, Get, Header, Inject, Param, Query, Req, Res } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import {
  publicBookingViewSchema,
  publicSlotsResponseSchema,
  PUBLIC_BOOKING_ERROR_CODES as C,
  PROBLEM_CONTENT_TYPE,
} from '@spamkt/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { Public } from '../../../platform/security/route-access.js';
import { tenantIdOf } from '../../../platform/tenant/tenant.js';
import { PublicBookingService } from './public-booking.service.js';

// Zod's JSON Schema has a broader type vocabulary than OpenAPI's SchemaObject.
const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as unknown as SchemaObject;
@ApiTags('public-booking')
@Controller('public/booking')
export class PublicBookingController {
  constructor(@Inject(PublicBookingService) private readonly service: PublicBookingService) {}

  @Get(':token')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'publicBookingView',
    summary: 'View a public booking or proposal link.',
  })
  @ApiParam({ name: 'token', type: String })
  @ApiOkResponse({ schema: schema(publicBookingViewSchema) })
  @ApiProblemResponse(403, 'BOOKING_DISABLED')
  @ApiProblemResponse(404, 'BOOKING_LINK_INVALID')
  view(
    @Req() req: Request,
    @Param('token') token: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(req, res, (tenantId) => this.service.view(tenantId, token));
  }

  @Get(':token/slots')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'publicBookingSlots',
    summary: 'List public slots at the link branch.',
  })
  @ApiParam({ name: 'token', type: String })
  @ApiQuery({ name: 'service', format: 'uuid' })
  @ApiQuery({ name: 'date', type: String, format: 'date' })
  @ApiQuery({ name: 'performer', format: 'uuid', required: false })
  @ApiOkResponse({ schema: schema(publicSlotsResponseSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(403, 'BOOKING_DISABLED')
  @ApiProblemResponse(404, 'BOOKING_LINK_INVALID')
  slots(
    @Req() req: Request,
    @Param('token') token: string,
    @Query() query: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(req, res, (tenantId) => this.service.slots(tenantId, token, query));
  }

  private async respond<T>(req: Request, res: Response, work: (tenantId: string) => Promise<T>) {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    const tenantId = tenantIdOf(req);
    if (!tenantId) throw new AppException(404, C.BOOKING_LINK_INVALID);
    try {
      return await guarded(work(tenantId));
    } catch (error) {
      if (
        !(error instanceof AppException) ||
        ![C.BOOKING_DISABLED, C.BOOKING_LINK_INVALID].some((c) => c === error.code)
      )
        throw error;
      // Deliberately constant across routes/requests: no request-specific problem fields.
      // The actual correlation id remains in X-Request-Id and the access log.
      const status = error.getStatus();
      res.status(status).type(PROBLEM_CONTENT_TYPE);
      return JSON.stringify({
        type: 'about:blank',
        title: status === 403 ? 'Forbidden' : 'Not Found',
        status,
        code: error.code,
        instance: '/public/booking/:token',
        requestId: '',
      });
    }
  }
}
