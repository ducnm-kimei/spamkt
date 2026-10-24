// Tenant authentication of every route (S1-07h; US-TEN-01..03, issue #194, CLAUDE.md invariants 1,
// 2, 7). Default deny: unless the route is @Public() (auth.decorators.ts) a request needs
//   1. a tenant TenantMiddleware resolved from the Host (tenantIdOf): none means the platform host
//      (/platform/*, S1-03i) or no tenant at all, and a tenant token is never accepted there; S1-15
//      gives the platform API its own guard and metadata;
//   2. exactly one `Authorization: Bearer <access token>` header (never a cookie, a query parameter
//      or a body field);
//   3. a valid access token (verifyAccessToken: HS256, aud = tenant, closed claims, 15 minutes);
//   4. its `tid` equal to the Host's tenant (a token of tenant A on host B is refused);
//   5. its session live for its user, the user and the tenant active, read from the database on
//      every request through withTenant (isSessionActive, owner decision on #214): a revoked session
//      is refused at once on every instance, whatever Redis holds.
// Refusals are one 401 problem (AUTH_UNAUTHENTICATED, or AUTH_TOKEN_EXPIRED so the client refreshes)
// with `WWW-Authenticate: Bearer`; which check failed is never said. A database failure in step 5 is
// a 503 SERVICE_UNAVAILABLE and never authenticates (fail closed). Success binds the verified
// principal to the request server side (principalOf), for handlers and S1-08's permission guard;
// ids never come from the request otherwise. Order (createApp): TenantMiddleware, then the global
// SameOriginGuard (a cross-origin unsafe request is its 403 before any token check), then this
// guard, then controller guards. Nothing here logs or echoes the token.
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { API_ERROR_CODES, AUTH_ERROR_CODES } from '@spamkt/shared';
import type { Request, Response } from 'express';
import type { ApiAuthConfig } from '../../platform/config/auth.js';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { tenantIdOf } from '../../platform/tenant/tenant.js';
import { routeAccessOf } from './auth.decorators.js';
import { isSessionActive } from './sessions.repository.js';
import { type AccessTokenClaims, AccessTokenError, verifyAccessToken } from './token.service.js';

/** Who an authenticated request acts for: all three from the verified token and the database. */
export interface TenantPrincipal {
  readonly tenantId: string;
  readonly userId: string;
  readonly sessionId: string;
}

const principals = new WeakMap<object, TenantPrincipal>();

/** The principal AuthGuard verified for `req`; undefined on a public route or before the guard. */
export const principalOf = (req: object): TenantPrincipal | undefined => principals.get(req);

/** `Bearer <token>` (scheme case-insensitive, RFC 7235); the token is checked by verification. */
const BEARER = /^Bearer +(\S+)$/i;

/** The bearer token of the one Authorization header; undefined when absent, repeated or another
 * scheme (headersDistinct: Node would join repeated values). */
function bearerToken(req: Pick<Request, 'headersDistinct'>): string | undefined {
  const values = req.headersDistinct.authorization;
  if (values?.length !== 1) return undefined;
  return BEARER.exec(values[0]!)?.[1];
}

/** Built by createApp from the validated auth settings (APP_ROLE=api). */
export class AuthGuard implements CanActivate {
  constructor(
    private readonly auth: Pick<ApiAuthConfig, 'jwtSecret' | 'accessTokenTtlSeconds'>,
    /** The session check; tests inject a failing one. */
    private readonly sessionActive: (
      tenantId: string,
      principal: { readonly sub: string; readonly sid: string },
    ) => Promise<boolean> = (tenantId, principal) =>
      withTenant(tenantId, (tx) => isSessionActive(tx, principal)),
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (routeAccessOf(context.getHandler(), context.getClass()) === 'public') return true;
    // No other transport is served yet: anything but HTTP is refused until it has its own check.
    if (context.getType() !== 'http') return false;
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const refuse = (code: string = AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED) => {
      http.getResponse<Response>().setHeader('WWW-Authenticate', 'Bearer');
      return new AppException(401, code);
    };
    const tenantId = tenantIdOf(req);
    const token = bearerToken(req);
    if (tenantId === undefined || token === undefined) throw refuse();
    let claims: AccessTokenClaims;
    try {
      claims = await verifyAccessToken(this.auth, token);
    } catch (error) {
      if (!(error instanceof AccessTokenError)) throw error;
      throw refuse(error.reason === 'expired' ? AUTH_ERROR_CODES.AUTH_TOKEN_EXPIRED : undefined);
    }
    if (claims.tid !== tenantId) throw refuse();
    let active: boolean;
    try {
      active = await this.sessionActive(tenantId, claims);
    } catch (error) {
      // The cause (type and code only) reaches the 5xx log line; the client sees a bare 503.
      const unavailable = new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE);
      throw Object.assign(unavailable, { cause: error });
    }
    if (!active) throw refuse();
    principals.set(req, { tenantId, userId: claims.sub, sessionId: claims.sid });
    return true;
  }
}
