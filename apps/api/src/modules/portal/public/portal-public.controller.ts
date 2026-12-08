import { Controller, Get, Header, Inject, Req, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags, type SchemaObject } from '@nestjs/swagger';
import {
  portalPublicHomeSchema,
  portalPublicManifestSchema,
  PROBLEM_CONTENT_TYPE,
} from '@spamkt/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse, RETRY_AFTER_HEADER } from '../../../platform/openapi/dto.js';
import { Public } from '../../../platform/security/route-access.js';
import { tenantIdOf } from '../../../platform/tenant/tenant.js';
import { PortalPublicLimiter, PortalPublicLimiterError } from './portal-public-limiter.js';
import { PortalPublicService } from './portal-public.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as unknown as SchemaObject;
@ApiTags('portal-public')
@Controller('portal/public')
export class PortalPublicController {
  constructor(
    @Inject(PortalPublicService) private readonly service: PortalPublicService,
    @Inject(PortalPublicLimiter) private readonly limiter: PortalPublicLimiter,
  ) {}
  @Get('home')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({ operationId: 'portalPublicHome', summary: 'View the public spa portal.' })
  @ApiOkResponse({ schema: schema(portalPublicHomeSchema) })
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  home(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, (tenantId) => this.service.home(tenantId));
  }
  @Get('manifest')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalPublicManifest',
    summary: 'View the public spa web app manifest.',
  })
  @ApiOkResponse({ schema: schema(portalPublicManifestSchema) })
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  manifest(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, (tenantId) => this.service.manifest(tenantId));
  }
  private async respond<T>(req: Request, res: Response, work: (tenantId: string) => Promise<T>) {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    try {
      const tenantId = tenantIdOf(req);
      if (!tenantId) throw new AppException(404, 'PORTAL_UNAVAILABLE');
      if (!req.ip) throw new PortalPublicLimiterError();
      const admitted = await this.limiter.admit(tenantId, req.ip);
      if (!admitted.ok) {
        res.setHeader('Retry-After', String(admitted.retryAfter));
        throw new AppException(429, 'RATE_LIMITED');
      }
      return await guarded(work(tenantId));
    } catch (error) {
      if (error instanceof PortalPublicLimiterError)
        throw new AppException(503, 'RATE_LIMIT_UNAVAILABLE');
      if (
        !(error instanceof AppException) ||
        !['PORTAL_UNAVAILABLE', 'NOT_FOUND'].includes(error.code)
      )
        throw error;
      res.status(404).type(PROBLEM_CONTENT_TYPE);
      return JSON.stringify({
        type: 'about:blank',
        title: 'Not Found',
        status: 404,
        code: error.code,
        instance: '/portal/public',
        requestId: '',
      });
    }
  }
}
