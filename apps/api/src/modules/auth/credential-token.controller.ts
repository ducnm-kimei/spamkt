// Credential links over HTTP (S1-10e; US-TEN-01, US-TEN-06; CLAUDE.md invariants 2, 3, 7, 8):
//   POST /api/users/:id/{activation-link,password-reset-link}  user.manage; empty body only; 200
//     {link, expiresAt} once, no-store. The link is the tenant's own origin (the validated Host and
//     the request's scheme: https in production, http only for localhost) + a FIXED page path + the
//     token after `#`. No field, header or query chooses the origin, path or redirect.
//   POST /api/auth/credential-token/consume (@Public)  strict {token, newPassword}; the tenant ONLY
//     from the resolved Host (as login does), the trusted req.ip; 204, opens no session, no-store.
// Thin adapters: CredentialLinkService / CredentialTokenConsumeService own every rule.
import { Body, Controller, Header, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import {
  ApiBody,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  CREDENTIAL_TOKEN_ERROR_CODES,
  type CredentialLinkResponse,
  credentialLinkRequestSchema,
  credentialLinkResponseSchema,
  credentialTokenConsumeRequestSchema,
} from '@spamkt/shared';
import type { Request, Response } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse, RETRY_AFTER_HEADER } from '../../platform/openapi/dto.js';
import { Public, RequirePermission } from '../../platform/security/route-access.js';
import { normalizeHost } from '../../platform/tenant/host.js';
import { tenantIdOf } from '../../platform/tenant/tenant.js';
import { ROLE_ESCALATION } from './account-access.repository.js';
import { LOGIN_BUSY_RETRY_AFTER_S, unavailable } from './auth.controller.js';
import { CredentialLinkService, type IssuedCredentialLink } from './credential-link.service.js';
import {
  CredentialTokenConsumeService,
  CredentialTokenRateLimitedError,
} from './credential-token-consume.service.js';
import { actorOf, auditContextOf, guarded, uuidParam } from './me-sessions.controller.js';

/** Fixed frontend pages (S1-18) the links point at; nothing from a request reaches them. */
export const CREDENTIAL_LINK_PATHS = {
  activation: '/kich-hoat',
  password_reset: '/dat-lai-mat-khau',
} as const;

export class CredentialLinkResponseDto implements CredentialLinkResponse {
  @ApiProperty({
    maxLength: 2048,
    description:
      '<tenant origin><fixed page>#<token>: shown once, never retrievable again. The token is in the fragment, so no server or log sees it in a URL.',
  })
  link!: string;

  @ApiProperty({ format: 'date-time', description: '72 h (activation) or 1 h (reset) from issue.' })
  expiresAt!: string;
}

/** The issue routes take no field: an absent body or `{}`. */
class EmptyBodyDto {}

class CredentialConsumeRequestDto {
  @ApiProperty({ minLength: 43, maxLength: 43, description: 'Canonical base64url, 32 bytes.' })
  token!: string;

  @ApiProperty({
    minLength: 1,
    maxLength: 1024,
    format: 'password',
    description: 'Creation policy.',
  })
  newPassword!: string;
}

/** Swagger classes of this controller, checked against the zod contracts by the tests. */
export const CREDENTIAL_TOKEN_MODELS = {
  CredentialLinkResponseDto,
  CredentialConsumeRequestDto,
  EmptyBodyDto,
};

const DUMMY_TOKEN = 'A'.repeat(43);
const DUMMY_AT = '2000-01-01T00:00:00.000Z';
const BAD = `Malformed id or a non-empty body (${API_ERROR_CODES.BAD_REQUEST}).`;
const DENIED = `Missing user.manage (PERMISSION_DENIED) or a stronger target (${ROLE_ESCALATION}).`;
const MISSING = `Target outside the complete scope, or of another tenant (${API_ERROR_CODES.NOT_FOUND}).`;
const UNAVAILABLE = `Unavailable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}).`;

/** `<scheme>://<canonical host>[:port]<fixed path>#` of this very request: the hostname from the
 * tenant boundary's normalizer (lower-case, no trailing dot, single valid Host) plus the port of
 * that same Host, scheme req.protocol (TRUST_PROXY decides X-Forwarded-Proto; X-Forwarded-Host is
 * never read). The raw Host header is never copied. */
function linkPrefixOf(req: Request, purpose: keyof typeof CREDENTIAL_LINK_PATHS): string {
  const values = req.headersDistinct.host ?? [];
  const host = normalizeHost(values[0], values);
  if (host === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
  const port = /:([0-9]+)$/.exec(values[0]!)?.[1];
  return `${req.protocol}://${host}${port === undefined ? '' : `:${port}`}${CREDENTIAL_LINK_PATHS[purpose]}#`;
}

/** Validates the origin of THIS request for the purpose (503 if it is a deployment fault, e.g. a
 * proxy without TRUST_PROXY) and returns the response builder. Call it BEFORE writing anything, so
 * a bad origin never leaves a retired link or a created user behind. */
export function credentialLinkBuilder(
  req: Request,
  purpose: keyof typeof CREDENTIAL_LINK_PATHS,
): (issued: IssuedCredentialLink) => CredentialLinkResponse {
  const prefix = linkPrefixOf(req, purpose);
  if (
    !credentialLinkResponseSchema.safeParse({ link: prefix + DUMMY_TOKEN, expiresAt: DUMMY_AT })
      .success
  ) {
    throw unavailable(LOGIN_BUSY_RETRY_AFTER_S, false);
  }
  return (issued) => {
    const reply = credentialLinkResponseSchema.safeParse({
      link: prefix + issued.token,
      expiresAt: issued.expiresAt.toISOString(),
    });
    if (!reply.success) throw unavailable(LOGIN_BUSY_RETRY_AFTER_S, false);
    return reply.data;
  };
}

@ApiTags('users')
@Controller()
export class CredentialTokenController {
  constructor(
    @Inject(CredentialLinkService) private readonly links: CredentialLinkService,
    @Inject(CredentialTokenConsumeService) private readonly consumer: CredentialTokenConsumeService,
  ) {}

  @Post('users/:id/activation-link')
  @RequirePermission('user.manage')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'issueActivationLink',
    summary: 'Issue the one-time activation link of an invited account (replaces the earlier one).',
  })
  @ApiBody({ type: EmptyBodyDto, required: false })
  @ApiOkResponse({ type: CredentialLinkResponseDto, description: 'Shown once.' })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, `Not signed in (${AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED}).`)
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(
    409,
    `SELF_TARGET, or ${CREDENTIAL_TOKEN_ERROR_CODES.CREDENTIAL_LINK_STATE_CONFLICT} (not invited).`,
  )
  @ApiProblemResponse(503, UNAVAILABLE)
  activation(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return this.#issue(req, id, body, 'activation');
  }

  @Post('users/:id/password-reset-link')
  @RequirePermission('user.manage')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'issuePasswordResetLink',
    summary:
      'Issue the one-time password-reset link of an active account (replaces the earlier one).',
  })
  @ApiBody({ type: EmptyBodyDto, required: false })
  @ApiOkResponse({ type: CredentialLinkResponseDto, description: 'Shown once.' })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, `Not signed in (${AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED}).`)
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(
    409,
    `SELF_TARGET, or ${CREDENTIAL_TOKEN_ERROR_CODES.CREDENTIAL_LINK_STATE_CONFLICT} (not active).`,
  )
  @ApiProblemResponse(503, UNAVAILABLE)
  passwordReset(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return this.#issue(req, id, body, 'password_reset');
  }

  @Post('auth/credential-token/consume')
  @Public()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'consumeCredentialToken',
    summary: 'Set a password with a one-time link token (activates an invited account).',
  })
  @ApiBody({ type: CredentialConsumeRequestDto })
  @ApiNoContentResponse({
    description: 'Password set; every earlier session revoked; none opened.',
  })
  @ApiProblemResponse(
    400,
    `Not a consume body (${API_ERROR_CODES.BAD_REQUEST}), unknown, malformed, wrong-tenant, ` +
      `superseded, expired or used token (${CREDENTIAL_TOKEN_ERROR_CODES.CREDENTIAL_TOKEN_INVALID}, ` +
      `all alike), or a password against the policy (${AUTH_ERROR_CODES.PASSWORD_POLICY}).`,
  )
  @ApiProblemResponse(
    429,
    `Too many attempts from this address (${AUTH_ERROR_CODES.AUTH_TOO_MANY_ATTEMPTS}).`,
    { headers: RETRY_AFTER_HEADER('Seconds until an attempt is admitted again.') },
  )
  @ApiProblemResponse(503, UNAVAILABLE, {
    headers: RETRY_AFTER_HEADER('Seconds to wait before retrying.'),
  })
  async consume(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ): Promise<void> {
    const parsed = credentialTokenConsumeRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const tenantId = tenantIdOf(req);
    if (tenantId === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
    // No address: the socket is already gone, like a client that aborted.
    if (req.ip === undefined) throw unavailable(LOGIN_BUSY_RETRY_AFTER_S, true);
    const aborted = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) aborted.abort();
    };
    res.once('close', onClose);
    try {
      await guarded(
        this.consumer.consume({
          ...parsed.data,
          tenantId,
          ip: req.ip,
          context: auditContextOf(req),
          signal: aborted.signal,
        }),
      );
    } catch (error) {
      if (error instanceof CredentialTokenRateLimitedError) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
        throw new AppException(429, AUTH_ERROR_CODES.AUTH_TOO_MANY_ATTEMPTS);
      }
      throw error;
    } finally {
      res.off('close', onClose);
    }
  }

  async #issue(
    req: Request,
    id: string,
    body: unknown,
    purpose: keyof typeof CREDENTIAL_LINK_PATHS,
  ): Promise<CredentialLinkResponse> {
    // An absent body is the empty one; anything else (extra keys, arrays, scalars) is a 400.
    if (!credentialLinkRequestSchema.safeParse(body ?? {}).success) {
      throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    }
    // The origin is checked BEFORE the service retires the earlier link and audits.
    const build = credentialLinkBuilder(req, purpose);
    const target = uuidParam(id);
    const actor = actorOf(req);
    const context = auditContextOf(req);
    const issued: IssuedCredentialLink = await guarded(
      purpose === 'activation'
        ? this.links.activation(actor, target, context)
        : this.links.passwordReset(actor, target, context),
    );
    return build(issued);
  }
}
