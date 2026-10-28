// Tenant authentication of every route (S1-07h; US-TEN-01..03, issue #194, CLAUDE.md invariants 1,
// 2, 7). Default deny, by the route's one access mode (platform/security/route-access.ts):
//   public         served, no check; never on the platform surface (a /platform/* path): 404;
//   platform, platform-entry
//                  the Super Admin API (@Platform(), @PlatformAuthEntry(), S1-15l): never
//                  authenticated by a tenant token. Served only when a platform guard is registered
//                  (createPlatformGuard: none without the platform auth settings) and the request
//                  is on the platform surface (raw Host = PLATFORM_HOST, /platform/* path) with no
//                  tenant: otherwise 404, as TenantMiddleware answers a host mismatch. Then the
//                  platform guard decides (modules/platform/auth/platform.guard.ts) with the same
//                  401s and 503 as below;
//   authenticated  (the default) needs
//     1. a tenant TenantMiddleware resolved from the Host (tenantIdOf): none means the platform host,
//        where a tenant token is never accepted;
//     2. exactly one `Authorization: Bearer <access token>` header (never a cookie, a query
//        parameter or a body field);
//     3. a valid access token (verifyAccessToken: HS256, aud = tenant, closed claims, 15 minutes);
//     4. its `tid` equal to the Host's tenant (a token of tenant A on host B is refused);
//     5. its session live for its user, the user and the tenant active, read from the database on
//        every request through withTenant (isSessionActive, owner decision on #214): a revoked
//        session is refused at once on every instance, whatever Redis holds.
// Refusals are one 401 problem (AUTH_UNAUTHENTICATED, or AUTH_TOKEN_EXPIRED so the client
// refreshes); which check failed is never said. WWW-Authenticate is `Bearer`, or `Bearer
// error="invalid_token"` once a token was presented (RFC 6750 §3.1). In step 5 an unreachable
// database (connection refused/reset/timeout, pool closed or exhausted, server shutting down) is a
// quiet 503 SERVICE_UNAVAILABLE with Retry-After, warned at most once a minute with a count, like
// the tenant directory; any other error is rethrown (a logged 500: a bug, not an outage). Neither
// ever authenticates. Success binds the verified principal to the request server side
// (principalOf), for handlers and S1-08's permission guard. Order (createApp): TenantMiddleware,
// the global SameOriginGuard (a cross-origin unsafe request is its 403 before any token check),
// this guard, then controller guards. Nothing here logs or echoes the token.
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { type AppLogger, LOG } from '@spamkt/logger';
import { API_ERROR_CODES, AUTH_ERROR_CODES } from '@spamkt/shared';
import type { Request, Response } from 'express';
import type { ApiAuthConfig } from '../../platform/config/auth.js';
import { DbAccessError, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { routeAccessOfContext } from '../../platform/security/route-access.js';
import { WARN_INTERVAL_MS } from '../../platform/tenant/host.js';
import { surfaceOf, tenantIdOf } from '../../platform/tenant/tenant.js';
import { isPlatformAccess } from '../platform/auth/platform.decorator.js';
import type { PlatformAuthentication, PlatformGuard } from '../platform/auth/platform.guard.js';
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

/** Retry-After (s) of the session check's 503. */
export const SESSION_CHECK_RETRY_AFTER_S = 5;
/** The `code` of the rate-limited warn while the session check cannot reach the database. */
export const SESSION_CHECK_UNAVAILABLE = 'SESSION_CHECK_UNAVAILABLE';

/** `Bearer <token>` (scheme case-insensitive, RFC 7235); the token is checked by verification. */
const BEARER = /^Bearer +(\S+)$/i;

/** Node socket errors, Postgres connection exceptions (class 08), shutdown / cannot-connect-now
 * (57P01-57P03), statement timeout (57014) and too many connections (53300). */
const UNAVAILABLE_CODES =
  /^(E(CONNREFUSED|CONNRESET|TIMEDOUT|HOSTUNREACH|NETUNREACH|PIPE|AI_AGAIN)|08...|57P0[123]|57014|53300)$/;
/** pg / pg-pool errors without a code: connect timeout, lost connection, query_timeout. */
const UNAVAILABLE_MESSAGES =
  /^(timeout exceeded when trying to connect|Connection terminated|Query read timeout)/;

/** True when `error` (or one of its first causes) says the database cannot be reached now. */
export function isDatabaseUnavailable(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    if (current instanceof DbAccessError) return current.code === 'DB_CLOSED';
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && UNAVAILABLE_CODES.test(code)) return true;
    if (code === undefined && UNAVAILABLE_MESSAGES.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}

/** The bearer token of the one Authorization header; undefined when absent, repeated or another
 * scheme (headersDistinct: Node would join repeated values). */
function bearerToken(req: Pick<Request, 'headersDistinct'>): string | undefined {
  const values = req.headersDistinct.authorization;
  if (values?.length !== 1) return undefined;
  return BEARER.exec(values[0]!)?.[1];
}

/** Built by createApp from the validated auth settings (APP_ROLE=api). */
export class AuthGuard implements CanActivate {
  /** 503s answered since the last (rate-limited) warn. */
  private unavailable = { at: -Infinity, count: 0 };

  constructor(
    private readonly reflector: Reflector,
    private readonly auth: Pick<ApiAuthConfig, 'jwtSecret' | 'accessTokenTtlSeconds'>,
    private readonly logger?: AppLogger,
    /** Authenticates the platform modes; none (no platform auth settings): they are refused. */
    private readonly platform?: PlatformGuard,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const mode = routeAccessOfContext(this.reflector, context);
    const http = context.getType() === 'http' ? context.switchToHttp() : undefined;
    const req = http?.getRequest<Request>();
    const platformPath = req !== undefined && surfaceOf(req.originalUrl ?? req.url) === 'platform';
    if (mode === 'public') {
      if (platformPath) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
      return true;
    }
    // No other transport is served yet: anything but HTTP is refused until it has its own check.
    if (http === undefined || req === undefined) return false;
    const tenantId = tenantIdOf(req);
    const token = bearerToken(req);
    const refuse = (code: string = AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED) => {
      const challenge = token === undefined ? 'Bearer' : 'Bearer error="invalid_token"';
      http.getResponse<Response>().setHeader('WWW-Authenticate', challenge);
      return new AppException(401, code);
    };
    if (isPlatformAccess(mode)) {
      const { platform } = this;
      if (platform === undefined || tenantId !== undefined || !platform.serves(req)) {
        throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
      }
      let outcome: PlatformAuthentication;
      try {
        outcome = await platform.authenticate(req, mode, token);
      } catch (error) {
        if (!isDatabaseUnavailable(error)) throw error;
        throw this.unavailableError();
      }
      if (outcome === 'served') return true;
      throw refuse(outcome === 'expired' ? AUTH_ERROR_CODES.AUTH_TOKEN_EXPIRED : undefined);
    }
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
      active = await withTenant(tenantId, (tx) => isSessionActive(tx, claims));
    } catch (error) {
      if (!isDatabaseUnavailable(error)) throw error;
      throw this.unavailableError();
    }
    if (!active) throw refuse();
    principals.set(req, { tenantId, userId: claims.sub, sessionId: claims.sid });
    return true;
  }

  /** Quiet 503 + Retry-After; a warn with the count at most once a minute. */
  private unavailableError(): AppException {
    this.unavailable.count++;
    const now = performance.now();
    if (now - this.unavailable.at >= WARN_INTERVAL_MS) {
      const { count } = this.unavailable;
      this.logger?.warn(LOG.authSessionCheckDegraded, { code: SESSION_CHECK_UNAVAILABLE, count });
      this.unavailable = { at: now, count: 0 };
    }
    return new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, undefined, {
      retryAfter: SESSION_CHECK_RETRY_AFTER_S,
      quiet: true,
    });
  }
}
