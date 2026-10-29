// Self-service password change (S1-09h; US-TEN-01, CLAUDE.md invariants 2, 7, 8): POST /api/me/password.
// Authenticated mode, no permission: the subject is ONLY the verified principal (never a body field).
// SameOriginGuard (global) covers the write. PasswordChangeService owns every rule: the other
// sessions die at once (the DB-backed AuthGuard checks the session on every request), the current
// one stays usable. The body and the passwords are never logged, audited or echoed: 204, no-store.
import { Body, Controller, Header, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import { ApiBody, ApiNoContentResponse, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { API_ERROR_CODES, AUTH_ERROR_CODES, passwordChangeRequestSchema } from '@spamkt/shared';
import type { Request, Response } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { PasswordChangeService } from './password-change.service.js';
import { actorOf, auditContextOf, guarded } from './me-sessions.controller.js';

class PasswordChangeRequestDto {
  @ApiProperty({ minLength: 1, format: 'password', description: 'Never trimmed or normalised.' })
  currentPassword!: string;

  @ApiProperty({ minLength: 1, format: 'password', description: 'Subject to the creation policy.' })
  newPassword!: string;
}

/** Swagger class of this controller, checked against the zod contract by the tests. */
export const PASSWORD_CHANGE_MODELS = { PasswordChangeRequestDto };

@ApiTags('auth')
@Controller('me/password')
@Authenticated()
export class PasswordChangeController {
  constructor(@Inject(PasswordChangeService) private readonly changes: PasswordChangeService) {}

  @Post()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'changeMyPassword',
    summary: 'Change my password; every other session of mine is revoked, this one stays.',
  })
  @ApiBody({ type: PasswordChangeRequestDto })
  @ApiNoContentResponse({ description: 'Changed; other sessions revoked.' })
  @ApiProblemResponse(
    400,
    `Not a password-change body (${API_ERROR_CODES.BAD_REQUEST}), wrong current password ` +
      `(${AUTH_ERROR_CODES.CURRENT_PASSWORD_INVALID}), new password against the policy ` +
      `(${AUTH_ERROR_CODES.PASSWORD_POLICY}) or equal to the current one (${AUTH_ERROR_CODES.PASSWORD_UNCHANGED}).`,
  )
  @ApiProblemResponse(
    409,
    `Changed meanwhile, retry (${AUTH_ERROR_CODES.PASSWORD_CHANGED_CONCURRENTLY}).`,
  )
  @ApiProblemResponse(503, `Busy or unavailable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}).`)
  async change(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ): Promise<void> {
    const parsed = passwordChangeRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const aborted = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) aborted.abort();
    };
    res.once('close', onClose);
    const actor = actorOf(req);
    try {
      await guarded(
        this.changes.change({
          ...actor,
          ...parsed.data,
          context: auditContextOf(req),
          signal: aborted.signal,
        }),
      );
    } finally {
      res.off('close', onClose);
    }
  }
}
