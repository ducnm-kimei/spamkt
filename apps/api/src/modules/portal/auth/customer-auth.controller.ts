// Customer-portal session endpoints (S11-03b; CLAUDE.md invariants 1, 7). Tenant from the Host,
// IP from req.ip (TRUST_PROXY), customer ids from the session cookie only (never a body). Login
// order: tenant, strict body, portal available, per-IP limit, then credentials; every refusal of
// credentials is one 401 PORTAL_LOGIN_FAILED. Cookie: spa_portal, HttpOnly, SameSite=Lax, 90 days.
import { Controller, Get, Header, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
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
  PORTAL_AUTH_ERROR_CODES,
  PORTAL_ERROR_CODES,
  PORTAL_SESSION_COOKIE,
  PORTAL_SESSION_TTL_SECONDS,
  portalAuthLoginRequestSchema,
  portalMeResponseSchema,
} from '@spamkt/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { API_CONFIG, type ApiConfig } from '../../../platform/config/config.module.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse, RETRY_AFTER_HEADER } from '../../../platform/openapi/dto.js';
import { Public } from '../../../platform/security/route-access.js';
import { tenantIdOf } from '../../../platform/tenant/tenant.js';
import { LoginAbortedError, LoginBusyError } from '../../auth/login.service.js';
import { CustomerAuthService } from './customer-auth.service.js';
import {
  clearPortalCookie,
  CustomerSession,
  customerPrincipalOf,
  portalCookieOptions,
} from './customer-session.guard.js';
import { PortalAuthLimiter, PortalAuthLimiterError } from './portal-auth-limiter.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as unknown as SchemaObject;
const unavailable = () => new AppException(404, PORTAL_ERROR_CODES.PORTAL_UNAVAILABLE);

@ApiTags('portal-auth')
@Controller('portal')
export class CustomerAuthController {
  constructor(
    @Inject(CustomerAuthService) private readonly service: CustomerAuthService,
    @Inject(PortalAuthLimiter) private readonly limiter: PortalAuthLimiter,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  @Post('auth/login')
  @Public()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalAuthLogin',
    summary: 'Log a customer in with phone and password; sets the HttpOnly spa_portal cookie.',
  })
  @ApiBody({ schema: schema(portalAuthLoginRequestSchema) })
  @ApiNoContentResponse({ description: 'Logged in: the session cookie is set.' })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_LOGIN_FAILED: every refusal of the credentials, alike.')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  async login(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const tenantId = tenantIdOf(req);
    if (tenantId === undefined) throw unavailable();
    const body = portalAuthLoginRequestSchema.safeParse(req.body);
    if (!body.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    await guarded(this.service.gate(tenantId));
    try {
      if (!req.ip) throw new PortalAuthLimiterError();
      const admitted = await this.limiter.admit(tenantId, 'login', { kind: 'ip', ip: req.ip });
      if (!admitted.ok) {
        res.setHeader('Retry-After', String(admitted.retryAfter));
        throw new AppException(429, 'RATE_LIMITED');
      }
    } catch (error) {
      if (error instanceof PortalAuthLimiterError)
        throw new AppException(503, 'RATE_LIMIT_UNAVAILABLE');
      throw error;
    }
    const aborted = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) aborted.abort();
    };
    res.once('close', onClose);
    let outcome;
    try {
      outcome = await guarded(this.service.login(tenantId, body.data, aborted.signal));
    } catch (error) {
      if (error instanceof LoginBusyError || error instanceof LoginAbortedError)
        throw new AppException(503, 'RATE_LIMIT_UNAVAILABLE');
      throw error;
    } finally {
      res.off('close', onClose);
    }
    if (outcome === 'invalid')
      throw new AppException(401, PORTAL_AUTH_ERROR_CODES.PORTAL_LOGIN_FAILED);
    res.cookie(PORTAL_SESSION_COOKIE, outcome.token, {
      ...portalCookieOptions(this.config),
      maxAge: PORTAL_SESSION_TTL_SECONDS * 1000,
    });
  }

  @Post('auth/logout')
  @Public()
  @CustomerSession()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalAuthLogout',
    summary: 'Log the customer out: revokes the session and clears the cookie.',
  })
  @ApiNoContentResponse({ description: 'Session revoked, cookie cleared.' })
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const principal = customerPrincipalOf(req)!;
    await guarded(this.service.logout(principal.tenantId, principal));
    clearPortalCookie(res, this.config);
  }

  @Get('me')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalMe',
    summary: 'The signed-in customer: masked phone and display name.',
  })
  @ApiOkResponse({ schema: schema(portalMeResponseSchema) })
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  me(@Req() req: Request) {
    const principal = customerPrincipalOf(req)!;
    return guarded(this.service.me(principal.tenantId, principal));
  }
}
