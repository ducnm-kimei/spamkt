// Customer-portal session endpoints (S11-03b; CLAUDE.md invariants 1, 7). Tenant from the Host,
// IP from req.ip (TRUST_PROXY), customer ids from the session cookie only (never a body). Login
// order: tenant, strict body, portal available, per-IP limit, then credentials; every refusal of
// credentials is one 401 PORTAL_LOGIN_FAILED. Cookie: spa_portal, HttpOnly, SameSite=Lax, 90 days.
import { Controller, Get, Header, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import {
  ApiAcceptedResponse,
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
  portalAuthChangePasswordRequestSchema,
  portalAuthLoginRequestSchema,
  portalAuthRegisterRequestSchema,
  portalAuthResetRequestSchema,
  portalAuthStartRequestSchema,
  portalAuthStartResponseSchema,
  portalAuthVerifyRequestSchema,
  portalAuthVerifyResponseSchema,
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

  @Post('auth/start')
  @Public()
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalAuthStart',
    summary: 'Ask for a verification code: always the same neutral 202 (nothing is revealed).',
  })
  @ApiBody({ schema: schema(portalAuthStartRequestSchema) })
  @ApiAcceptedResponse({ schema: schema(portalAuthStartResponseSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  async start(@Req() req: Request) {
    const tenantId = tenantIdOf(req);
    if (tenantId === undefined) throw unavailable();
    const body = portalAuthStartRequestSchema.safeParse(req.body);
    if (!body.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    try {
      return await guarded(this.service.start(tenantId, req.ip, body.data));
    } catch (error) {
      if (error instanceof PortalAuthLimiterError)
        throw new AppException(503, 'RATE_LIMIT_UNAVAILABLE');
      throw error;
    }
  }

  @Post('auth/verify')
  @Public()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalAuthVerify',
    summary: 'Exchange a verification code for a one-time ticket.',
  })
  @ApiBody({ schema: schema(portalAuthVerifyRequestSchema) })
  @ApiOkResponse({ schema: schema(portalAuthVerifyResponseSchema) })
  @ApiProblemResponse(400, 'PORTAL_PROOF_INVALID: every wrong, expired or used code, alike.')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  async verify(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const tenantId = tenantIdOf(req);
    if (tenantId === undefined) throw unavailable();
    const body = portalAuthVerifyRequestSchema.safeParse(req.body);
    if (!body.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    let outcome;
    try {
      outcome = await guarded(this.service.verify(tenantId, req.ip, body.data));
    } catch (error) {
      if (error instanceof PortalAuthLimiterError)
        throw new AppException(503, 'RATE_LIMIT_UNAVAILABLE');
      throw error;
    }
    if (!outcome.ok) {
      res.setHeader('Retry-After', String(outcome.retryAfter));
      throw new AppException(429, 'RATE_LIMITED');
    }
    return { ticket: outcome.ticket, purpose: outcome.purpose, expiresAt: outcome.expiresAt };
  }

  @Post('auth/reset')
  @Public()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalAuthReset',
    summary:
      'Set a new password with a reset ticket; revokes every session of the account (no login).',
  })
  @ApiBody({ schema: schema(portalAuthResetRequestSchema) })
  @ApiNoContentResponse({ description: 'Password changed; every session of the account revoked.' })
  @ApiProblemResponse(400, 'BAD_REQUEST, PORTAL_PROOF_INVALID: every unusable ticket, alike.')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  async reset(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const tenantId = tenantIdOf(req);
    if (tenantId === undefined) throw unavailable();
    const body = portalAuthResetRequestSchema.safeParse(req.body);
    if (!body.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const aborted = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) aborted.abort();
    };
    res.once('close', onClose);
    let refused;
    try {
      refused = await guarded(this.service.reset(tenantId, req.ip, body.data, aborted.signal));
    } catch (error) {
      if (
        error instanceof PortalAuthLimiterError ||
        error instanceof LoginBusyError ||
        error instanceof LoginAbortedError
      )
        throw new AppException(503, 'RATE_LIMIT_UNAVAILABLE');
      throw error;
    } finally {
      res.off('close', onClose);
    }
    if (refused !== undefined) {
      res.setHeader('Retry-After', String(refused.retryAfter));
      throw new AppException(429, 'RATE_LIMITED');
    }
  }

  @Post('auth/change-password')
  @Public()
  @CustomerSession()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalAuthChangePassword',
    summary:
      'Change the password of the signed-in customer (current password as proof); revokes every other session, keeps this one.',
  })
  @ApiBody({ schema: schema(portalAuthChangePasswordRequestSchema) })
  @ApiNoContentResponse({ description: 'Password changed; other sessions revoked.' })
  @ApiProblemResponse(
    400,
    'BAD_REQUEST, PORTAL_CURRENT_PASSWORD_INVALID: a wrong current password counts toward the login lockout (never 401: that means signed out).',
  )
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  async changePassword(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const principal = customerPrincipalOf(req)!;
    const body = portalAuthChangePasswordRequestSchema.safeParse(req.body);
    if (!body.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const aborted = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) aborted.abort();
    };
    res.once('close', onClose);
    let outcome;
    try {
      outcome = await guarded(
        this.service.changePassword(principal, req.ip, body.data, aborted.signal),
      );
    } catch (error) {
      if (
        error instanceof PortalAuthLimiterError ||
        error instanceof LoginBusyError ||
        error instanceof LoginAbortedError
      )
        throw new AppException(503, 'RATE_LIMIT_UNAVAILABLE');
      throw error;
    } finally {
      res.off('close', onClose);
    }
    if (outcome.kind === 'limited') {
      res.setHeader('Retry-After', String(outcome.retryAfter));
      throw new AppException(429, 'RATE_LIMITED');
    }
    if (outcome.kind === 'invalid')
      throw new AppException(400, PORTAL_AUTH_ERROR_CODES.PORTAL_CURRENT_PASSWORD_INVALID);
  }

  @Post('auth/register')
  @Public()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalAuthRegister',
    summary:
      'Create the customer account with a register ticket, linking the customer profile by phone, Zalo UID or globalId; sets the HttpOnly spa_portal cookie.',
  })
  @ApiBody({ schema: schema(portalAuthRegisterRequestSchema) })
  @ApiNoContentResponse({ description: 'Registered: the session cookie is set.' })
  @ApiProblemResponse(400, 'BAD_REQUEST, PORTAL_PROOF_INVALID: every unusable ticket, alike.')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(
    409,
    'PORTAL_REGISTER_UNAVAILABLE (identities of two profiles: nothing registered, the ticket stays usable), PORTAL_ACCOUNT_EXISTS, PORTAL_TERMS_OUTDATED.',
  )
  @ApiProblemResponse(429, 'RATE_LIMITED', {
    headers: RETRY_AFTER_HEADER('Seconds until admission.'),
  })
  @ApiProblemResponse(503, 'RATE_LIMIT_UNAVAILABLE')
  async register(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const tenantId = tenantIdOf(req);
    if (tenantId === undefined) throw unavailable();
    const body = portalAuthRegisterRequestSchema.safeParse(req.body);
    if (!body.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const aborted = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) aborted.abort();
    };
    res.once('close', onClose);
    let outcome;
    try {
      outcome = await guarded(this.service.register(tenantId, req.ip, body.data, aborted.signal));
    } catch (error) {
      if (
        error instanceof PortalAuthLimiterError ||
        error instanceof LoginBusyError ||
        error instanceof LoginAbortedError
      )
        throw new AppException(503, 'RATE_LIMIT_UNAVAILABLE');
      throw error;
    } finally {
      res.off('close', onClose);
    }
    switch (outcome.kind) {
      case 'limited':
        res.setHeader('Retry-After', String(outcome.retryAfter));
        throw new AppException(429, 'RATE_LIMITED');
      case 'conflict':
        throw new AppException(409, PORTAL_AUTH_ERROR_CODES.PORTAL_REGISTER_UNAVAILABLE);
      case 'exists':
        throw new AppException(409, PORTAL_AUTH_ERROR_CODES.PORTAL_ACCOUNT_EXISTS);
      case 'terms':
        throw new AppException(409, PORTAL_AUTH_ERROR_CODES.PORTAL_TERMS_OUTDATED);
      case 'registered':
        res.cookie(PORTAL_SESSION_COOKIE, outcome.token, {
          ...portalCookieOptions(this.config),
          maxAge: PORTAL_SESSION_TTL_SECONDS * 1000,
        });
    }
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
