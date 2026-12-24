// Public brand routes (S23-02c): no login. The tenant is only the one the Host resolved to
// (`tenantIdOf`); no parameter selects one. An unknown host gets the default spamkt brand. Nothing
// here returns a tenant id, slug, status, storage key or URL.
import {
  Controller,
  Get,
  Header,
  Inject,
  Param,
  Query,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiQuery,
  ApiResponse,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import { BRAND_ICON_NAMES, type BrandIconName, brandInfoSchema } from '@spamkt/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AppException } from '../../platform/errors/problem.filter.js';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse, RETRY_AFTER_HEADER } from '../../platform/openapi/dto.js';
import { Public } from '../../platform/security/route-access.js';
import { tenantIdOf } from '../../platform/tenant/tenant.js';
import {
  PortalPublicLimiter,
  PortalPublicLimiterError,
} from '../portal/public/portal-public-limiter.js';
import { BrandPublicService } from './brand-public.service.js';

/** One rate-limit bucket per IP for requests without a tenant (the default brand). */
const BRAND_DEFAULT_SCOPE = '00000000-0000-4000-8000-000000000000';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as unknown as SchemaObject;
const isIconName = (name: string): name is BrandIconName =>
  (BRAND_ICON_NAMES as readonly string[]).includes(name);

/** Does `If-None-Match` hold `etag` (comma list, weak prefix ignored) or `*`? */
function matches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  return header
    .split(',')
    .map((part) => part.trim().replace(/^W\//, ''))
    .some((part) => part === '*' || part === etag);
}

@ApiTags('brand')
@Controller('brand')
export class BrandPublicController {
  constructor(
    @Inject(BrandPublicService) private readonly service: BrandPublicService,
    @Inject(PortalPublicLimiter) private readonly limiter: PortalPublicLimiter,
  ) {}

  @Get('info')
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'brandInfo',
    summary: 'Name, colour and icon version of the spa of this host (default brand if none).',
  })
  @ApiOkResponse({ schema: schema(brandInfoSchema) })
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  async info(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.admit(req, res);
    return guarded(this.service.info(tenantIdOf(req)));
  }

  @Get('icon/:name')
  @Public()
  @ApiOperation({
    operationId: 'brandIcon',
    summary: 'One icon of the spa of this host (initial-letter or default icon when no logo).',
    description:
      'Immutable cache only when `v` equals the served icon version; an older `v` still gets the current icon with `no-cache`.',
  })
  @ApiProduces('image/png')
  @ApiParam({ name: 'name', enum: [...BRAND_ICON_NAMES] })
  @ApiQuery({ name: 'v', required: false, type: String })
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  @ApiResponse({ status: 304, description: 'The ETag still matches.' })
  @ApiProblemResponse(404, 'NOT_FOUND')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  async icon(
    @Param('name') name: string,
    @Query('v') v: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile | undefined> {
    await this.admit(req, res);
    if (!isIconName(name)) throw new AppException(404, 'NOT_FOUND');
    const { version, bytes } = await guarded(this.service.icon(tenantIdOf(req), name));
    const etag = `"${version}.${name}"`;
    res.set({
      'Content-Type': 'image/png',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ETag: etag,
      'Cache-Control': typeof v === 'string' && v === version ? IMMUTABLE : 'no-cache',
    });
    if (matches(req.headers['if-none-match'], etag)) {
      res.status(304);
      return undefined;
    }
    return new StreamableFile(bytes, { type: 'image/png' });
  }

  private async admit(req: Request, res: Response): Promise<void> {
    try {
      if (!req.ip) throw new PortalPublicLimiterError();
      const admitted = await this.limiter.admit(tenantIdOf(req) ?? BRAND_DEFAULT_SCOPE, req.ip);
      if (!admitted.ok) {
        res.setHeader('Retry-After', String(admitted.retryAfter));
        throw new AppException(429, 'RATE_LIMITED');
      }
    } catch (error) {
      if (error instanceof PortalPublicLimiterError)
        throw new AppException(503, 'RATE_LIMIT_UNAVAILABLE');
      throw error;
    }
  }
}
