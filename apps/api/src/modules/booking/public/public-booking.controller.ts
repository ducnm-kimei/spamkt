import { createHash } from 'node:crypto';
import {
  PublicBookingLimiter,
  PublicBookingLimiterError,
  type PublicBookingBucket,
} from './public-booking-limiter.js';
import { PublicBookingWriteService } from './public-booking-write.service.js';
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
  Res,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import {
  publicHoldBodySchema,
  publicHoldResponseSchema,
  publicBookingRequestBodySchema,
  publicBookingRequestResponseSchema,
  publicBookingViewSchema,
  publicSlotsResponseSchema,
  PUBLIC_BOOKING_ERROR_CODES as C,
  PROBLEM_CONTENT_TYPE,
} from '@spamkt/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse, RETRY_AFTER_HEADER } from '../../../platform/openapi/dto.js';
import { Public } from '../../../platform/security/route-access.js';
import { tenantIdOf } from '../../../platform/tenant/tenant.js';
import { PublicBookingService } from './public-booking.service.js';

// Zod's JSON Schema has a broader type vocabulary than OpenAPI's SchemaObject.
const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as unknown as SchemaObject;
@ApiTags('public-booking')
@Controller('public/booking')
export class PublicBookingController {
  constructor(
    @Inject(PublicBookingService) private readonly service: PublicBookingService,
    @Inject(PublicBookingWriteService) private readonly writer: PublicBookingWriteService,
    @Inject(PublicBookingLimiter) private readonly limiter: PublicBookingLimiter,
  ) {}

  @Get(':token')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'publicBookingView',
    summary: 'View a public booking or proposal link.',
  })
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  @ApiParam({ name: 'token', type: String })
  @ApiOkResponse({ schema: schema(publicBookingViewSchema) })
  @ApiProblemResponse(403, 'BOOKING_DISABLED')
  @ApiProblemResponse(404, 'BOOKING_LINK_INVALID')
  view(
    @Req() req: Request,
    @Param('token') token: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(req, res, token, 'read', (tenantId) => this.service.view(tenantId, token));
  }

  @Get(':token/slots')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'publicBookingSlots',
    summary: 'List public slots at the link branch.',
  })
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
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
    return this.respond(req, res, token, 'read', (tenantId) =>
      this.service.slots(tenantId, token, query),
    );
  }

  @Post(':token/hold')
  @HttpCode(200)
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({ operationId: 'publicBookingHold', summary: 'Hold a public booking slot.' })
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  @ApiParam({ name: 'token', type: String })
  @ApiBody({ schema: schema(publicHoldBodySchema) })
  @ApiOkResponse({ schema: schema(publicHoldResponseSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(403, 'BOOKING_DISABLED')
  @ApiProblemResponse(404, 'BOOKING_LINK_INVALID')
  @ApiProblemResponse(409, 'SLOT_TAKEN')
  @ApiProblemResponse(422, 'START_NOT_ON_STEP')
  hold(
    @Req() req: Request,
    @Param('token') token: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(req, res, token, 'hold', (tenantId) =>
      this.writer.hold(tenantId, token, body),
    );
  }

  @Post(':token/requests')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'publicBookingRequest',
    summary: 'Submit a public booking request.',
  })
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  @ApiParam({ name: 'token', type: String })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 64 },
  })
  @ApiBody({ schema: schema(publicBookingRequestBodySchema) })
  @ApiCreatedResponse({ schema: schema(publicBookingRequestResponseSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(403, 'BOOKING_DISABLED')
  @ApiProblemResponse(404, 'BOOKING_LINK_INVALID')
  @ApiProblemResponse(409, 'BOOKING_ALREADY_OPEN')
  @ApiProblemResponse(422, 'INVALID_PHONE or START_NOT_ON_STEP')
  request(
    @Req() req: Request,
    @Param('token') token: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(req, res, token, 'request', (tenantId) =>
      this.writer.request(tenantId, token, body, key),
    );
  }

  @Post(':token/proposal/confirm')
  @HttpCode(200)
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'publicBookingConfirmProposal',
    summary: 'Confirm the proposed appointment time.',
  })
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  @ApiParam({ name: 'token', type: String })
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'startsAt'],
      properties: {
        status: { type: 'string', enum: ['confirmed'] },
        startsAt: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiProblemResponse(403, 'BOOKING_DISABLED')
  @ApiProblemResponse(404, 'BOOKING_LINK_INVALID')
  @ApiProblemResponse(409, 'SLOT_TAKEN')
  @ApiProblemResponse(422, 'START_NOT_ON_STEP')
  confirm(
    @Req() req: Request,
    @Param('token') token: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(req, res, token, 'confirm', (tenantId) =>
      this.writer.confirmProposal(tenantId, token),
    );
  }

  private async respond<T>(
    req: Request,
    res: Response,
    token: string,
    bucket: PublicBookingBucket,
    work: (tenantId: string) => Promise<T>,
  ) {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    const tenantId = tenantIdOf(req);
    if (!tenantId) throw new AppException(404, C.BOOKING_LINK_INVALID);
    try {
      if (!req.ip) throw new PublicBookingLimiterError();
      const digest = createHash('sha256').update(Buffer.from(token, 'base64url')).digest();
      const admitted = await this.limiter.admit(tenantId, bucket, req.ip, digest);
      if (!admitted.ok) {
        res.setHeader('Retry-After', String(admitted.retryAfter));
        throw new AppException(429, 'RATE_LIMITED');
      }
      return await guarded(work(tenantId));
    } catch (error) {
      if (error instanceof PublicBookingLimiterError)
        throw new AppException(503, 'RATE_LIMIT_UNAVAILABLE');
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
