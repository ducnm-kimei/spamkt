// Shared HTTP pieces of the one-time credential links (S1-10e, S1-13f): the response DTO and the
// builder of the link from the validated origin of THIS request. Neutral on purpose: the auth routes
// and POST /api/users import it without loading each other's controllers.
import { ApiProperty } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  type CredentialLinkResponse,
  credentialLinkResponseSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { normalizeHost } from '../../platform/tenant/host.js';
import type { IssuedCredentialLink } from './credential-link.service.js';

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

const DUMMY_TOKEN = 'A'.repeat(43);
const DUMMY_AT = '2000-01-01T00:00:00.000Z';
/** `<scheme>://<canonical host>[:port]<fixed path>#` of this very request: the hostname from the
 * tenant boundary's normalizer (lower-case, no trailing dot, single valid Host) plus the port of
 * that same Host, scheme req.protocol (TRUST_PROXY decides X-Forwarded-Proto; X-Forwarded-Host is
 * never read). The raw Host header is never copied. */
function linkPrefixOf(
  req: Request,
  purpose: keyof typeof CREDENTIAL_LINK_PATHS,
  tenantHost?: string,
): string {
  const values = req.headersDistinct.host ?? [];
  const host = normalizeHost(values[0], values);
  if (host === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
  const port = /:([0-9]+)$/.exec(values[0]!)?.[1];
  // The Super Admin issues links on the PLATFORM host for a tenant that lives on its own host: the
  // scheme and port are this request's, the host is the tenant's (canonical, from the directory).
  return `${req.protocol}://${tenantHost ?? host}${port === undefined ? '' : `:${port}`}${CREDENTIAL_LINK_PATHS[purpose]}#`;
}

/** Validates the origin of THIS request for the purpose (503 if it is a deployment fault, e.g. a
 * proxy without TRUST_PROXY) and returns the response builder. Call it BEFORE writing anything, so
 * a bad origin never leaves a retired link or a created user behind. `tenantHost`: the link points
 * at that tenant host instead of this request's (Super Admin routes, S1-16l). */
export function credentialLinkBuilder(
  req: Request,
  purpose: keyof typeof CREDENTIAL_LINK_PATHS,
  tenantHost?: string,
): (issued: IssuedCredentialLink) => CredentialLinkResponse {
  const prefix = linkPrefixOf(req, purpose, tenantHost);
  if (
    !credentialLinkResponseSchema.safeParse({ link: prefix + DUMMY_TOKEN, expiresAt: DUMMY_AT })
      .success
  ) {
    throw unavailable();
  }
  return (issued) => {
    const reply = credentialLinkResponseSchema.safeParse({
      link: prefix + issued.token,
      expiresAt: issued.expiresAt.toISOString(),
    });
    if (!reply.success) throw unavailable();
    return reply.data;
  };
}

function unavailable(): AppException {
  return new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, undefined, {
    retryAfter: 1,
    quiet: false,
  });
}
