// Super Admin auth endpoints (S1-15m; US-ADM-01, Q-16 (a); CLAUDE.md invariants 1 (exception 3), 7,
// 8): the tenant AuthController (modules/auth/auth.controller.ts, S1-07i) on the platform surface.
// Served only on the raw PLATFORM_HOST under /platform/* (AuthGuard + PlatformGuard: 404 anywhere
// else, whatever X-Forwarded-Host says), behind the global SameOriginGuard; IP from req.ip
// (TRUST_PROXY), ids never from a body.
//   login   (@PlatformAuthEntry) strict body: email, password AND TOTP code; 401
//           PLATFORM_AUTH_INVALID_CREDENTIALS for every refusal; 429 PLATFORM_AUTH_TOO_MANY_ATTEMPTS
//           and 503 with Retry-After (argon2 queue full, client gone, Redis or database down).
//   refresh (@PlatformAuthEntry) cookie only; any refusal is 401 PLATFORM_AUTH_REFRESH_INVALID and
//           clears the cookie.
//   logout  (@Platform) own session; clears the cookie, also on AuthGuard's 401 (not when expired).
// Cookie spa_platform_refresh: host-only (no Domain), HttpOnly, SameSite=Strict,
// Path=/api/platform/auth, Secure (AUTH_COOKIE_SECURE); cleared with the same attributes. It never
// meets the tenant cookie (another name and path, and the platform host serves no tenant).
import {
  type ArgumentsHost,
  Body,
  Catch,
  Controller,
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
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import type { AppLogger } from '@spamkt/logger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  PLATFORM_AUTH_ERROR_CODES,
  PLATFORM_TOTP_DIGITS,
  type PlatformAccessTokenResponse,
  platformLoginRequestSchema,
} from '@spamkt/shared';
import type { CookieOptions, Request, Response } from 'express';
import { type ApiConfig, InjectApiConfig } from '../../../platform/config/config.module.js';
import type { ApiPlatformAuthConfig } from '../../../platform/config/platform-auth.js';
import { AppException, ProblemFilter } from '../../../platform/errors/problem.filter.js';
import { LOGGER, requestIdOf } from '../../../platform/logger/http-logging.js';
import { ApiProblemResponse, RETRY_AFTER_HEADER } from '../../../platform/openapi/dto.js';
import {
  deviceOf,
  LOGIN_BUSY_RETRY_AFTER_S,
  LOGIN_LIMITER_RETRY_AFTER_S,
} from '../../auth/auth.controller.js';
import { isDatabaseUnavailable, SESSION_CHECK_RETRY_AFTER_S } from '../../auth/auth.guard.js';
import { LoginLimiterError } from '../../auth/login-limiter.js';
import { LoginAbortedError, LoginBusyError } from '../../auth/login.service.js';
import { PlatformLoginService } from './login.service.js';
import { Platform, PlatformAuthEntry } from './platform.decorator.js';
import { platformPrincipalOf } from './platform.guard.js';
import { PlatformSessionService } from './session.service.js';

const unavailable = (retryAfter: number, quiet: boolean) =>
  new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, undefined, { retryAfter, quiet });
/** An unreachable database is a quiet 503 + Retry-After, as in AuthGuard; other errors pass. */
const guarded = <T>(work: Promise<T>): Promise<T> =>
  work.catch((error: unknown) => {
    throw isDatabaseUnavailable(error) ? unavailable(SESSION_CHECK_RETRY_AFTER_S, true) : error;
  });

class PlatformLoginRequestDto {
  @ApiProperty({ description: 'Super Admin email (normalised by the API).', minLength: 1 })
  email!: string;

  @ApiProperty({ description: 'Never trimmed or normalised.', minLength: 1, format: 'password' })
  password!: string;

  @ApiProperty({
    description: 'Current code of the authenticator app (TOTP, mandatory).',
    pattern: `^[0-9]{${PLATFORM_TOTP_DIGITS}}$`,
  })
  totpCode!: string;
}

class PlatformAccessTokenResponseDto implements PlatformAccessTokenResponse {
  @ApiProperty({ description: 'Platform access token (JWT): send as Authorization: Bearer.' })
  accessToken!: string;

  @ApiProperty({ enum: ['Bearer'] })
  tokenType!: 'Bearer';

  @ApiProperty({ type: 'integer', minimum: 1, description: 'Seconds until the token expires.' })
  expiresIn!: number;
}

/** Swagger classes of this controller, checked against the zod contracts by the tests. */
export const PLATFORM_AUTH_MODELS = { PlatformLoginRequestDto, PlatformAccessTokenResponseDto };

const cookieOf = ({ refreshCookie: c }: ApiPlatformAuthConfig): CookieOptions => ({
  path: c.path,
  httpOnly: c.httpOnly,
  sameSite: c.sameSite,
  secure: c.secure,
});

/** The one platform refresh cookie's value; undefined when absent or sent more than once. */
function refreshCookieOf(req: Request, name: string): string | undefined {
  const values = (req.headers.cookie ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1));
  return values.length === 1 ? values[0] : undefined;
}

/** Answers like ProblemFilter, after clearing the platform cookie on a 401 (refused logouts). */
@Catch()
export class PlatformLogoutProblemFilter extends ProblemFilter {
  constructor(
    @Inject(LOGGER) logger: AppLogger,
    @InjectApiConfig() private readonly config: ApiConfig,
  ) {
    super(logger);
  }

  override catch(exception: unknown, host: ArgumentsHost): void {
    // AuthGuard's 401 only: not an expired token (the client refreshes, then retries), not a
    // cross-site request (403) nor a request off the platform surface (404).
    if (
      host.getType() === 'http' &&
      exception instanceof AppException &&
      exception.getStatus() === 401 &&
      exception.code !== AUTH_ERROR_CODES.AUTH_TOKEN_EXPIRED
    ) {
      const platformAuth = this.config.platformAuth!;
      const res = host.switchToHttp().getResponse<Response>();
      res.clearCookie(platformAuth.refreshCookie.name, cookieOf(platformAuth));
    }
    super.catch(exception, host);
  }
}

@ApiTags('platform-auth')
@Controller('platform/auth')
export class PlatformAuthController {
  readonly #auth: ApiPlatformAuthConfig;

  constructor(
    @Inject(PlatformLoginService) private readonly logins: PlatformLoginService,
    @Inject(PlatformSessionService) private readonly sessions: PlatformSessionService,
    @InjectApiConfig() config: ApiConfig,
  ) {
    this.#auth = config.platformAuth!;
  }

  @Post('login')
  @PlatformAuthEntry()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'platformAuthLogin',
    summary: 'Super Admin login: email, password and TOTP code, on the platform host only.',
  })
  @ApiBody({ type: PlatformLoginRequestDto })
  @ApiOkResponse({
    type: PlatformAccessTokenResponseDto,
    description: 'Logged in; the refresh token is set in the HttpOnly spa_platform_refresh cookie.',
  })
  @ApiProblemResponse(400, 'Not a platform login body (BAD_REQUEST).')
  @ApiProblemResponse(
    401,
    'Wrong email, password or TOTP code, whatever the reason ' +
      `(${PLATFORM_AUTH_ERROR_CODES.PLATFORM_AUTH_INVALID_CREDENTIALS}).`,
  )
  @ApiProblemResponse(
    429,
    'Too many failed logins from this address ' +
      `(${PLATFORM_AUTH_ERROR_CODES.PLATFORM_AUTH_TOO_MANY_ATTEMPTS}).`,
    { headers: RETRY_AFTER_HEADER('Seconds until a login is admitted again.') },
  )
  @ApiProblemResponse(503, `Login unavailable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}).`, {
    headers: RETRY_AFTER_HEADER('Seconds to wait before retrying the login.'),
  })
  async login(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ): Promise<PlatformAccessTokenResponse> {
    const parsed = platformLoginRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const aborted = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) aborted.abort();
    };
    res.once('close', onClose);
    const { audit, label } = this.#context(req);
    const ctx = { ...audit, ...(label === undefined ? {} : { deviceLabel: label }) };
    let outcome;
    try {
      outcome = await guarded(this.logins.login({ ...ctx, signal: aborted.signal }, parsed.data));
    } catch (error) {
      if (error instanceof LoginBusyError || error instanceof LoginAbortedError) {
        throw unavailable(LOGIN_BUSY_RETRY_AFTER_S, true);
      }
      if (error instanceof LoginLimiterError) throw unavailable(LOGIN_LIMITER_RETRY_AFTER_S, false);
      throw error;
    } finally {
      res.off('close', onClose);
    }
    if (outcome.kind === 'rate_limited') {
      res.setHeader('Retry-After', String(outcome.retryAfterSeconds));
      throw new AppException(429, PLATFORM_AUTH_ERROR_CODES.PLATFORM_AUTH_TOO_MANY_ATTEMPTS);
    }
    if (outcome.kind === 'invalid') {
      throw new AppException(401, PLATFORM_AUTH_ERROR_CODES.PLATFORM_AUTH_INVALID_CREDENTIALS);
    }
    return this.#issue(res, outcome);
  }

  @Post('refresh')
  @PlatformAuthEntry()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'platformAuthRefresh',
    summary: 'Rotate the spa_platform_refresh cookie; returns a new platform access token.',
  })
  @ApiOkResponse({
    type: PlatformAccessTokenResponseDto,
    description: 'Rotated; a new cookie is set.',
  })
  @ApiProblemResponse(
    401,
    'Missing, unknown, expired, revoked or reused refresh token: log in again ' +
      `(${PLATFORM_AUTH_ERROR_CODES.PLATFORM_AUTH_REFRESH_INVALID}); the cookie is cleared.`,
  )
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PlatformAccessTokenResponse> {
    const presented = refreshCookieOf(req, this.#auth.refreshCookie.name);
    const { audit } = this.#context(req);
    const outcome = await guarded(this.sessions.refresh(audit, presented));
    if (outcome.kind !== 'success') {
      res.clearCookie(this.#auth.refreshCookie.name, cookieOf(this.#auth));
      throw new AppException(401, PLATFORM_AUTH_ERROR_CODES.PLATFORM_AUTH_REFRESH_INVALID);
    }
    return this.#issue(res, outcome);
  }

  @Post('logout')
  @Platform()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @UseFilters(PlatformLogoutProblemFilter)
  @ApiOperation({
    operationId: 'platformAuthLogout',
    summary: 'Super Admin logout: revoke the current session and clear the refresh cookie.',
  })
  @ApiNoContentResponse({ description: 'Logged out: session revoked, cookie cleared.' })
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const principal = platformPrincipalOf(req);
    if (principal === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
    const subject = { sub: principal.adminId, sid: principal.sessionId };
    await guarded(this.sessions.logout(this.#context(req).audit, subject));
    res.clearCookie(this.#auth.refreshCookie.name, cookieOf(this.#auth));
  }

  /** Audit context (trusted IP, request id) and the User-Agent's platform label; never a tenant. */
  #context(req: Request): { audit: { ip: string; requestId?: string }; label?: string } {
    // No address: the socket is already gone, like a client that aborted.
    if (req.ip === undefined) throw unavailable(LOGIN_BUSY_RETRY_AFTER_S, true);
    const { label } = deviceOf(req.headers['user-agent']);
    const requestId = requestIdOf(req) || undefined;
    const audit = { ip: req.ip, ...(requestId === undefined ? {} : { requestId }) };
    return label === undefined ? { audit } : { audit, label };
  }

  /** Sets the platform refresh cookie and returns the access token body. */
  #issue(
    res: Response,
    tokens: {
      accessToken: string;
      expiresIn: number;
      refreshToken: string;
      refreshExpiresAt: Date;
    },
  ): PlatformAccessTokenResponse {
    res.cookie(this.#auth.refreshCookie.name, tokens.refreshToken, {
      ...cookieOf(this.#auth),
      expires: tokens.refreshExpiresAt,
    });
    return { accessToken: tokens.accessToken, tokenType: 'Bearer', expiresIn: tokens.expiresIn };
  }
}
