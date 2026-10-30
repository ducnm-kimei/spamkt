// PATCH /api/tenant/login-otp (S1-11f; US-TEN-04): switch the login OTP step for the caller's own
// tenant. tenant.settings (all scope, the only scope that permission has); the body is the strict
// shared schema. S1-12 composes LoginOtpSettingsService into its tenant settings API.
import { Body, Controller, Header, HttpCode, Inject, Patch, Req } from '@nestjs/common';
import { ApiBody, ApiNoContentResponse, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { API_ERROR_CODES, loginOtpSettingsRequestSchema, OTP_ERROR_CODES } from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { LoginOtpSettingsService } from './login-otp-settings.service.js';
import { actorOf, auditContextOf, guarded } from './me-sessions.controller.js';

class LoginOtpSettingsRequestDto {
  @ApiProperty({ enum: ['off', 'on'] })
  loginOtp!: 'off' | 'on';
}

@ApiTags('tenant')
@Controller('tenant/login-otp')
export class LoginOtpSettingsController {
  constructor(
    @Inject(LoginOtpSettingsService) private readonly settings: LoginOtpSettingsService,
  ) {}

  @Patch()
  @RequirePermission('tenant.settings')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'setTenantLoginOtp',
    summary: 'Turn the login OTP step on or off for this tenant.',
  })
  @ApiBody({ type: LoginOtpSettingsRequestDto })
  @ApiNoContentResponse({ description: 'Saved (also when the value was already that).' })
  @ApiProblemResponse(
    400,
    `Not a { loginOtp: "off" | "on" } body (${API_ERROR_CODES.BAD_REQUEST}).`,
  )
  @ApiProblemResponse(403, 'Missing tenant.settings (PERMISSION_DENIED).')
  @ApiProblemResponse(
    409,
    `Turning it on (off to on) while no OTP channel can deliver (${OTP_ERROR_CODES.OTP_CHANNEL_UNAVAILABLE}); nothing changes. Already on is a 204 no-op.`,
  )
  async set(@Req() req: Request, @Body() body: unknown): Promise<void> {
    const parsed = loginOtpSettingsRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    await guarded(this.settings.set(actorOf(req), parsed.data.loginOtp, auditContextOf(req)));
  }
}
