// Tenant auth endpoints (S1-07i; US-TEN-01..03, US-AUD-01, #194; invariants 1, 2, 7), all behind
// SameOriginGuard; tenant from the Host, IP from req.ip (TRUST_PROXY), ids never from a body.
//   login (@Public)   strict body; 401 AUTH_INVALID_CREDENTIALS for every refusal; 429/503 with
//                     Retry-After (503: argon2 queue full, client gone, Redis or database down).
//   refresh (@Public) cookie only; any refusal is 401 AUTH_REFRESH_INVALID and clears the cookie.
//   logout            own session; clears the cookie, also on AuthGuard's 401 (not when expired).
// Cookie: host-only, HttpOnly, SameSite=Strict, Path=/api/auth, Secure (but development HTTP).
import {
  Body,
  Catch,
  Controller,
  type ArgumentsHost,
  Header,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  UseFilters,
} from '@nestjs/common';
import {
  ApiBody,
  ApiExtraModels,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { AppLogger } from '@spamkt/logger';
import {
  type AccessTokenResponse,
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  type LoginOtpRequiredResponse,
  loginRequestSchema,
  OTP_ERROR_CODES,
} from '@spamkt/shared';
import type { CookieOptions, Request, Response } from 'express';
import type { ApiAuthConfig } from '../../platform/config/auth.js';
import { type ApiConfig, InjectApiConfig } from '../../platform/config/config.module.js';
import { AppException, ProblemFilter } from '../../platform/errors/problem.filter.js';
import { LOGGER, requestIdOf } from '../../platform/logger/http-logging.js';
import { ApiProblemResponse, RETRY_AFTER_HEADER } from '../../platform/openapi/dto.js';
import { Authenticated, Public } from '../../platform/security/route-access.js';
import { tenantIdOf } from '../../platform/tenant/tenant.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { isDatabaseUnavailable, principalOf, SESSION_CHECK_RETRY_AFTER_S } from './auth.guard.js';
import { LoginLimiterError } from './login-limiter.js';
import {
  type IssuedTokens,
  LoginAbortedError,
  LoginBusyError,
  LoginService,
} from './login.service.js';
import { OtpChannelUnavailableError } from './otp-channel.js';
import { SessionService } from './session.service.js';

/** Retry-After (s): logins queued for argon2 / client gone, and the limiter's Redis down. */
export const LOGIN_BUSY_RETRY_AFTER_S = 1;
export const LOGIN_LIMITER_RETRY_AFTER_S = 5;
export const unavailable = (retryAfter: number, quiet: boolean) =>
  new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, undefined, { retryAfter, quiet });
/** An unreachable database is a quiet 503 + Retry-After, as in AuthGuard; other errors pass. */
const guarded = <T>(work: Promise<T>): Promise<T> =>
  work.catch((error: unknown) => {
    throw isDatabaseUnavailable(error) ? unavailable(SESSION_CHECK_RETRY_AFTER_S, true) : error;
  });

class LoginRequestDto {
  @ApiProperty({ description: 'Phone number (VN by default) or email.', minLength: 1 })
  identifier!: string;

  @ApiProperty({ description: 'Never trimmed or normalised.', minLength: 1, format: 'password' })
  password!: string;
}

class AccessTokenResponseDto implements AccessTokenResponse {
  @ApiProperty({ description: 'Tenant access token (JWT): send as Authorization: Bearer.' })
  accessToken!: string;

  @ApiProperty({ enum: ['Bearer'] })
  tokenType!: 'Bearer';

  @ApiProperty({ type: 'integer', minimum: 1, description: 'Seconds until the token expires.' })
  expiresIn!: number;
}

class LoginOtpRequiredResponseDto implements LoginOtpRequiredResponse {
  @ApiProperty({ enum: ['otp_required'] })
  status!: 'otp_required';

  @ApiProperty({ format: 'uuid', description: 'Short-lived bearer capability; never log it.' })
  challengeId!: string;

  @ApiProperty({ format: 'date-time' })
  expiresAt!: string;
}

/** Swagger classes of this controller, checked against the zod contracts by the tests. */
export const AUTH_MODELS = { LoginRequestDto, AccessTokenResponseDto, LoginOtpRequiredResponseDto };

export const cookieOf = ({ refreshCookie: c }: ApiAuthConfig): CookieOptions => ({
  path: c.path,
  httpOnly: c.httpOnly,
  sameSite: c.sameSite,
  secure: c.secure,
});

/** The one refresh cookie's value; undefined when absent or sent more than once. */
function refreshCookieOf(req: Request, name: string): string | undefined {
  const values = (req.headers.cookie ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1));
  return values.length === 1 ? values[0] : undefined;
}

// Priority order, not position in the string: Android UAs read "(Linux; Android 14; ...)".
const PLATFORMS = ['iPhone', 'iPad', 'Android', 'Windows', 'Macintosh', 'Linux'] as const;

/** Coarse device (audit context) and platform label (session) from the User-Agent, never the raw
 * header. */
export function deviceOf(ua = ''): { device: NonNullable<AuditContext['device']>; label?: string } {
  const label = PLATFORMS.find((name) => ua.includes(name))?.replace('Macintosh', 'macOS');
  const mobile = label === 'iPhone' || (label === 'Android' && /Mobile/.test(ua));
  const tablet = label === 'iPad' || label === 'Android';
  const device = mobile ? 'mobile' : tablet ? 'tablet' : label ? 'desktop' : 'other';
  return { device, ...(label === undefined ? {} : { label }) };
}

/** Tenant (Host; never missing past TenantMiddleware), trusted IP, device, request id. */
export function loginContextOf(req: Request) {
  const tenantId = tenantIdOf(req);
  if (tenantId === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
  // No address: the socket is already gone, like a client that aborted.
  if (req.ip === undefined) throw unavailable(LOGIN_BUSY_RETRY_AFTER_S, true);
  const { device, label } = deviceOf(req.headers['user-agent']);
  const requestId = requestIdOf(req) || undefined;
  return { tenantId, ip: req.ip, device, deviceLabel: label, requestId };
}

/** Sets the refresh cookie (the one place its attributes are applied) and returns the access
 * token body: shared by login, refresh and OTP verification. */
export function issueRefreshCookie(
  res: Response,
  auth: ApiAuthConfig,
  tokens: IssuedTokens,
): AccessTokenResponse {
  res.cookie(auth.refreshCookie.name, tokens.refreshToken, {
    ...cookieOf(auth),
    expires: tokens.refreshExpiresAt,
  });
  return { accessToken: tokens.accessToken, tokenType: 'Bearer', expiresIn: tokens.expiresIn };
}

/** Answers like ProblemFilter, after clearing the refresh cookie on a 401 (refused logouts). */
@Catch()
export class LogoutProblemFilter extends ProblemFilter {
  constructor(
    @Inject(LOGGER) logger: AppLogger,
    @InjectApiConfig() private readonly config: ApiConfig,
  ) {
    super(logger);
  }

  override catch(exception: unknown, host: ArgumentsHost): void {
    // AuthGuard's 401 only, not an expired token (the client refreshes, then retries) nor a
    // cross-site request (SameOriginGuard's 403).
    if (
      host.getType() === 'http' &&
      exception instanceof AppException &&
      exception.getStatus() === 401 &&
      exception.code !== AUTH_ERROR_CODES.AUTH_TOKEN_EXPIRED
    ) {
      const { name } = this.config.auth!.refreshCookie;
      host.switchToHttp().getResponse<Response>().clearCookie(name, cookieOf(this.config.auth!));
    }
    super.catch(exception, host);
  }
}

@ApiExtraModels(LoginOtpRequiredResponseDto)
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  readonly #auth: ApiAuthConfig;

  constructor(
    @Inject(LoginService) private readonly logins: LoginService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @InjectApiConfig() config: ApiConfig,
  ) {
    this.#auth = config.auth!;
  }

  @Post('login')
  @Public()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'authLogin',
    summary: 'Log in with a phone number or email and a password on the tenant of the Host.',
  })
  @ApiBody({ type: LoginRequestDto })
  @ApiOkResponse({
    description:
      'Logged in (the refresh token is set in the HttpOnly spa_refresh cookie), or, only when ' +
      'the tenant requires a login code, status otp_required with no session or cookie.',
    schema: {
      oneOf: [
        { $ref: getSchemaPath(AccessTokenResponseDto) },
        { $ref: getSchemaPath(LoginOtpRequiredResponseDto) },
      ],
    },
  })
  @ApiProblemResponse(400, 'Not a login body (BAD_REQUEST).')
  @ApiProblemResponse(
    401,
    `Wrong credentials, whatever the reason (${AUTH_ERROR_CODES.AUTH_INVALID_CREDENTIALS}).`,
  )
  @ApiProblemResponse(
    429,
    `Too many failed logins from this address (${AUTH_ERROR_CODES.AUTH_TOO_MANY_ATTEMPTS}).`,
    { headers: RETRY_AFTER_HEADER('Seconds until a login is admitted again.') },
  )
  @ApiProblemResponse(
    503,
    `Login unavailable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}), or the tenant requires a login ` +
      `code and no channel can deliver it (${OTP_ERROR_CODES.OTP_CHANNEL_UNAVAILABLE}).`,
    { headers: RETRY_AFTER_HEADER('Seconds to wait before retrying the login.') },
  )
  async login(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ): Promise<AccessTokenResponse | LoginOtpRequiredResponse> {
    const parsed = loginRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const aborted = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) aborted.abort();
    };
    res.once('close', onClose);
    const ctx = { ...loginContextOf(req), signal: aborted.signal };
    let outcome;
    try {
      outcome = await guarded(this.logins.login(ctx, parsed.data));
    } catch (error) {
      if (error instanceof LoginBusyError || error instanceof LoginAbortedError) {
        throw unavailable(LOGIN_BUSY_RETRY_AFTER_S, true);
      }
      if (error instanceof LoginLimiterError) throw unavailable(LOGIN_LIMITER_RETRY_AFTER_S, false);
      if (error instanceof OtpChannelUnavailableError) {
        throw new AppException(503, OTP_ERROR_CODES.OTP_CHANNEL_UNAVAILABLE, undefined, {
          retryAfter: LOGIN_LIMITER_RETRY_AFTER_S,
          quiet: true,
        });
      }
      throw error;
    } finally {
      res.off('close', onClose);
    }
    if (outcome.kind === 'rate_limited') {
      res.setHeader('Retry-After', String(outcome.retryAfterSeconds));
      throw new AppException(429, AUTH_ERROR_CODES.AUTH_TOO_MANY_ATTEMPTS);
    }
    if (outcome.kind === 'invalid') {
      throw new AppException(401, AUTH_ERROR_CODES.AUTH_INVALID_CREDENTIALS);
    }
    if (outcome.kind === 'otp_required') {
      return {
        status: 'otp_required',
        challengeId: outcome.challengeId,
        expiresAt: outcome.expiresAt.toISOString(),
      };
    }
    return this.#issue(res, outcome);
  }

  @Post('refresh')
  @Public()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'authRefresh',
    summary: 'Rotate the refresh token of the spa_refresh cookie; returns a new access token.',
  })
  @ApiOkResponse({ type: AccessTokenResponseDto, description: 'Rotated; a new cookie is set.' })
  @ApiProblemResponse(
    401,
    `Missing, unknown, expired, revoked or reused refresh token: log in again ` +
      `(${AUTH_ERROR_CODES.AUTH_REFRESH_INVALID}); the cookie is cleared.`,
  )
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AccessTokenResponse> {
    const presented = refreshCookieOf(req, this.#auth.refreshCookie.name);
    const outcome = await guarded(this.sessions.refresh(loginContextOf(req), presented));
    if (outcome.kind !== 'success') {
      res.clearCookie(this.#auth.refreshCookie.name, cookieOf(this.#auth));
      throw new AppException(401, AUTH_ERROR_CODES.AUTH_REFRESH_INVALID);
    }
    return this.#issue(res, outcome);
  }

  @Post('logout')
  @Authenticated()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @UseFilters(LogoutProblemFilter)
  @ApiOperation({
    operationId: 'authLogout',
    summary: 'Log out: revoke the current session and clear the refresh cookie.',
  })
  @ApiNoContentResponse({ description: 'Logged out: session revoked, cookie cleared.' })
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const principal = principalOf(req);
    if (principal === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
    const subject = { sub: principal.userId, sid: principal.sessionId };
    await guarded(this.sessions.logout(loginContextOf(req), subject));
    res.clearCookie(this.#auth.refreshCookie.name, cookieOf(this.#auth));
  }

  #issue(res: Response, tokens: IssuedTokens): AccessTokenResponse {
    return issueRefreshCookie(res, this.#auth, tokens);
  }
}
