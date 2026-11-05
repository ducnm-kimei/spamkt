// Socket.IO handshake authentication (S2-15a; US-INB-07; invariants 1, 2, 7): AuthGuard's checks
// for an upgrade no Nest guard sees. Raw Host, not PLATFORM_HOST; an Origin, if sent, of that very
// host:port (defence in depth: no cookie authenticates a socket); the token ONLY from `auth.token`
// (never query, header or cookie); its `tid` = the Host's tenant; its session live in the database.
// Codes: AUTH_TOKEN_EXPIRED, SERVICE_UNAVAILABLE (database unreachable), else AUTH_UNAUTHENTICATED.
import type { IncomingMessage } from 'node:http';
import { API_ERROR_CODES, AUTH_ERROR_CODES } from '@spamkt/shared';
import type { ApiAuthConfig } from '../../platform/config/auth.js';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { normalizeHost } from '../../platform/tenant/host.js';
import type { TenantResolver } from '../../platform/tenant/tenant.js';
import { isDatabaseUnavailable, type TenantPrincipal } from '../auth/auth.guard.js';
import { isSessionActive } from '../auth/sessions.repository.js';
import { AccessTokenError, verifyAccessToken } from '../auth/token.service.js';

/** Longest `auth.token` considered (an access token is a few hundred characters). */
export const REALTIME_TOKEN_MAX_LENGTH = 4096;
export type HandshakeOutcome =
  | { readonly ok: true; readonly principal: TenantPrincipal }
  | { readonly ok: false; readonly code: string };
export interface HandshakeDeps {
  readonly resolver: TenantResolver;
  readonly platformHost: string | undefined;
  readonly jwt: Pick<ApiAuthConfig, 'jwtSecret' | 'accessTokenTtlSeconds'>;
}

const refused = (code: string = AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED): HandshakeOutcome => ({
  ok: false,
  code,
});
const unavailable = (error: unknown) =>
  isDatabaseUnavailable(error) || (error instanceof AppException && error.getStatus() === 503);

/** No Origin, or exactly one http(s) Origin whose host and port are the raw Host's. */
function sameHostOrigin(request: IncomingMessage): boolean {
  const origins = request.headersDistinct.origin;
  if (origins === undefined) return true;
  const url = origins.length === 1 ? URL.parse(origins[0]!) : null; // null for Origin: null
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false;
  return url.host.toLowerCase() === (request.headers.host ?? '').toLowerCase();
}

export async function authenticateHandshake(
  request: IncomingMessage,
  auth: unknown,
  deps: HandshakeDeps,
): Promise<HandshakeOutcome> {
  const host = normalizeHost(request.headers.host, request.headersDistinct.host ?? []);
  const bad = host === undefined || host === deps.platformHost || !sameHostOrigin(request);
  if (bad) return refused();
  const tenantId = await deps.resolver
    .resolve(request)
    .catch((error: unknown) =>
      refused(unavailable(error) ? API_ERROR_CODES.SERVICE_UNAVAILABLE : undefined),
    );
  if (typeof tenantId !== 'string') return tenantId;
  const token =
    typeof auth === 'object' && auth !== null && !Array.isArray(auth)
      ? (auth as { token?: unknown }).token
      : undefined;
  if (typeof token !== 'string' || token === '' || token.length > REALTIME_TOKEN_MAX_LENGTH) {
    return refused();
  }
  const claims = await verifyAccessToken(deps.jwt, token).catch((error: unknown) => {
    if (!(error instanceof AccessTokenError)) throw error;
    return error.reason;
  });
  if (typeof claims === 'string') {
    return refused(claims === 'expired' ? AUTH_ERROR_CODES.AUTH_TOKEN_EXPIRED : undefined);
  }
  if (claims.tid !== tenantId) return refused();
  const active = await withTenant(tenantId, (tx) => isSessionActive(tx, claims)).catch(
    (error: unknown) => {
      if (!isDatabaseUnavailable(error)) throw error;
      return API_ERROR_CODES.SERVICE_UNAVAILABLE;
    },
  );
  if (active !== true) return refused(active === false ? undefined : active);
  return { ok: true, principal: { tenantId, userId: claims.sub, sessionId: claims.sid } };
}
