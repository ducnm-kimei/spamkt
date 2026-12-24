import { Controller, Get, Header, Inject, Param, Query, Req, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiTags, type SchemaObject } from '@nestjs/swagger';
import {
  portalPublicHomeSchema,
  portalPublicManifestSchema,
  portalPublicBranchListSchema,
  portalPublicBranchDetailSchema,
  portalPublicServiceListSchema,
  portalPublicServiceDetailSchema,
  portalPublicPackageListSchema,
  portalPublicPackageSchema,
  portalPublicSlotsSchema,
  portalPublicProductListSchema,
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
  @Get('branches')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({ operationId: 'portalPublicBranches', summary: 'List published branches.' })
  @ApiOkResponse({ schema: schema(portalPublicBranchListSchema) })
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  branches(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, (tenantId) => this.service.branches(tenantId));
  }
  @Get('branches/:id')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({ operationId: 'portalPublicBranch', summary: 'View a published branch.' })
  @ApiOkResponse({ schema: schema(portalPublicBranchDetailSchema) })
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE, NOT_FOUND')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  branch(@Param('id') id: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, (tenantId) => this.service.branch(tenantId, id));
  }
  @Get('services')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({ operationId: 'portalPublicServices', summary: 'List published services.' })
  @ApiOkResponse({ schema: schema(portalPublicServiceListSchema) })
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  services(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, (tenantId) => this.service.services(tenantId));
  }
  @Get('services/:id')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({ operationId: 'portalPublicService', summary: 'View a published service.' })
  @ApiOkResponse({ schema: schema(portalPublicServiceDetailSchema) })
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE, NOT_FOUND')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  serviceDetail(
    @Param('id') id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(req, res, (tenantId) => this.service.service(tenantId, id));
  }
  @Get('packages')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalPublicPackages',
    summary: 'List published service packages.',
  })
  @ApiOkResponse({ schema: schema(portalPublicPackageListSchema) })
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  packages(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, (tenantId) => this.service.packages(tenantId));
  }
  @Get('packages/:id')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalPublicPackage',
    summary: 'View a published service package.',
  })
  @ApiOkResponse({ schema: schema(portalPublicPackageSchema) })
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE, NOT_FOUND')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  packageDetail(
    @Param('id') id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(req, res, (tenantId) => this.service.packageDetail(tenantId, id));
  }
  @Get('products')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalPublicProducts',
    summary: 'List published retail products.',
  })
  @ApiOkResponse({ schema: schema(portalPublicProductListSchema) })
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  products(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, (tenantId) => this.service.products(tenantId));
  }
  @Get('slots')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalPublicSlots',
    summary: 'List free slots without holding them.',
  })
  @ApiQuery({ name: 'branch', type: String, required: true })
  @ApiQuery({ name: 'service', type: String, required: true })
  @ApiQuery({ name: 'date', schema: { type: 'string', format: 'date' }, required: true })
  @ApiOkResponse({ schema: schema(portalPublicSlotsSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE, NOT_FOUND')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  slots(@Query() query: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, (tenantId) => this.service.slots(tenantId, query));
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
