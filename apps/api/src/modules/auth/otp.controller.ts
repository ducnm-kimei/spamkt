// Login OTP endpoints (S1-11e; US-TEN-04), the second step after a password that answered
// otp_required. Both @Public behind SameOriginGuard; the tenant is ONLY the resolved Host and the
// user ONLY the stored challenge: the strict bodies carry the challenge id (a short-lived bearer
// capability: never logged) and, for verify, the code. Every unusable challenge (unknown, foreign,
// expired, consumed, stale, exhausted) and a wrong code is the same 401 OTP_INVALID.
//   verify  200 with login's own body and refresh cookie (issueRefreshCookie), or 401/429/503.
//   resend  204, a fresh code to the user's channel; 429 (OTP_RESEND_LIMIT, or Retry-After) / 503.
import { Body, Controller, Header, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import {
  ApiBody,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import {
  type AccessTokenResponse,
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  OTP_ERROR_CODES,
  otpResendRequestSchema,
  otpVerifyRequestSchema,
} from '@spamkt/shared';
import type { Request, Response } from 'express';
import { type ApiConfig, InjectApiConfig } from '../../platform/config/config.module.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse, RETRY_AFTER_HEADER } from '../../platform/openapi/dto.js';
import { Public } from '../../platform/security/route-access.js';
import {
  AUTH_MODELS,
  issueRefreshCookie,
  LOGIN_BUSY_RETRY_AFTER_S,
  LOGIN_LIMITER_RETRY_AFTER_S,
  loginContextOf,
  unavailable,
} from './auth.controller.js';
import { guarded } from './me-sessions.controller.js';
import { LoginLimiterError } from './login-limiter.js';
import { LoginAbortedError } from './login.service.js';
import { OtpChannelUnavailableError } from './otp-channel.js';
import { OtpService } from './otp.service.js';

class OtpVerifyRequestDto {
  @ApiProperty({ format: 'uuid', description: 'From the otp_required login answer.' })
  challengeId!: string;

  @ApiProperty({ pattern: '^[0-9]{6}$', description: 'The six-digit code, leading zeroes kept.' })
  code!: string;
}

class OtpResendRequestDto {
  @ApiProperty({ format: 'uuid' })
  challengeId!: string;
}

/** Swagger classes of this controller, checked against the zod contracts by the tests. */
export const OTP_MODELS = { OtpVerifyRequestDto, OtpResendRequestDto };

const INVALID = `Unknown, foreign, expired, used or exhausted challenge, or a wrong code, all alike (${OTP_ERROR_CODES.OTP_INVALID}).`;
const TOO_MANY = `Too many attempts (${AUTH_ERROR_CODES.AUTH_TOO_MANY_ATTEMPTS}, Retry-After)`;

@ApiTags('auth')
@Controller('auth/otp')
export class OtpController {
  readonly #auth;

  constructor(
    @Inject(OtpService) private readonly otp: OtpService,
    @InjectApiConfig() config: ApiConfig,
  ) {
    this.#auth = config.auth!;
  }

  @Post('verify')
  @Public()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'authOtpVerify',
    summary: 'Complete a login with the code sent after the password step.',
  })
  @ApiBody({ type: OtpVerifyRequestDto })
  @ApiOkResponse({
    type: AUTH_MODELS.AccessTokenResponseDto,
    description: 'Logged in: the same answer and refresh cookie as a password login.',
  })
  @ApiProblemResponse(400, 'Not a verify body (BAD_REQUEST).')
  @ApiProblemResponse(401, INVALID)
  @ApiProblemResponse(429, `${TOO_MANY}.`, {
    headers: RETRY_AFTER_HEADER('Seconds until an attempt is admitted again.'),
  })
  @ApiProblemResponse(503, `Unavailable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}).`, {
    headers: RETRY_AFTER_HEADER('Seconds to wait before retrying.'),
  })
  async verify(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ): Promise<AccessTokenResponse> {
    const parsed = otpVerifyRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    // As login: a client that disconnects before the commit leaves no consumed challenge/session.
    const aborted = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) aborted.abort();
    };
    res.once('close', onClose);
    const ctx = { ...loginContextOf(req), signal: aborted.signal };
    let outcome;
    try {
      outcome = await this.#run(() => this.otp.verify(ctx, parsed.data));
    } finally {
      res.off('close', onClose);
    }
    if (outcome.kind === 'rate_limited') this.#tooMany(res, outcome.retryAfterSeconds);
    if (outcome.kind !== 'success') throw new AppException(401, OTP_ERROR_CODES.OTP_INVALID);
    return issueRefreshCookie(res, this.#auth, outcome);
  }

  @Post('resend')
  @Public()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'authOtpResend',
    summary: 'Send a fresh code for a pending login (3 per challenge and per user per 15 minutes).',
  })
  @ApiBody({ type: OtpResendRequestDto })
  @ApiNoContentResponse({ description: 'A new code was sent; the previous one is void.' })
  @ApiProblemResponse(400, 'Not a resend body (BAD_REQUEST).')
  @ApiProblemResponse(401, INVALID)
  @ApiProblemResponse(
    429,
    `${OTP_ERROR_CODES.OTP_RESEND_LIMIT} (this challenge's resends are spent), or ${TOO_MANY}.`,
    { headers: RETRY_AFTER_HEADER('Seconds until a resend is admitted again (not for the cap).') },
  )
  @ApiProblemResponse(
    503,
    `Unavailable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}), or no channel can deliver the code (${OTP_ERROR_CODES.OTP_CHANNEL_UNAVAILABLE}).`,
    { headers: RETRY_AFTER_HEADER('Seconds to wait before retrying.') },
  )
  async resend(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ): Promise<void> {
    const parsed = otpResendRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const outcome = await this.#run(() => this.otp.resend(loginContextOf(req), parsed.data));
    if (outcome.kind === 'rate_limited') this.#tooMany(res, outcome.retryAfterSeconds);
    if (outcome.kind === 'resend_limit')
      throw new AppException(429, OTP_ERROR_CODES.OTP_RESEND_LIMIT);
    if (outcome.kind === 'invalid') throw new AppException(401, OTP_ERROR_CODES.OTP_INVALID);
  }

  #tooMany(res: Response, retryAfterSeconds: number): never {
    res.setHeader('Retry-After', String(retryAfterSeconds));
    throw new AppException(429, AUTH_ERROR_CODES.AUTH_TOO_MANY_ATTEMPTS);
  }

  /** Limiter (Redis) and database outages are quiet 503s with Retry-After; a channel refusal too. */
  async #run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await guarded(work());
    } catch (error) {
      if (error instanceof LoginLimiterError) throw unavailable(LOGIN_LIMITER_RETRY_AFTER_S, false);
      if (error instanceof LoginAbortedError) throw unavailable(LOGIN_BUSY_RETRY_AFTER_S, true);
      if (error instanceof OtpChannelUnavailableError) {
        throw new AppException(503, OTP_ERROR_CODES.OTP_CHANNEL_UNAVAILABLE, undefined, {
          retryAfter: LOGIN_LIMITER_RETRY_AFTER_S,
          quiet: true,
        });
      }
      throw error;
    }
  }
}
