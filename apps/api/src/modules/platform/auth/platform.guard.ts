// Super Admin authentication of @Platform() routes (S1-15l; US-ADM-01; CLAUDE.md invariants 1
// (exception 3), 2 and 7). Not a guard of its own: the global AuthGuard (modules/auth/auth.guard.ts)
// reads the one route access mode and hands the two platform modes here, so a route is checked
// exactly once and by exactly one authority. For either mode the request must be on the platform
// surface (serves): raw Host (never X-Forwarded-Host) equal to PLATFORM_HOST and a /platform/*
// path, as TenantMiddleware classified it; AuthGuard also requires that it has no tenant.
//   platform-entry  served (login and refresh protect themselves); no principal.
//   platform        (the default) needs
//     1. the bearer token AuthGuard extracted (one Authorization header, never a cookie);
//     2. a valid platform access token (PlatformTokenService: aud = platform, platform key, closed
//        claims, 15 minutes); a tenant token fails here, as a platform one fails the tenant check;
//     3. its session live for its admin and the admin active, read through withPlatform on every
//        request (isPlatformSessionActive): logout, a disabled admin or a CLI reset refuse an
//        unexpired token at once.
// Database errors propagate: AuthGuard answers an outage with its quiet 503, anything else is a
// 500; neither authenticates. Success binds the platform principal (platformPrincipalOf), never a
// tenant one (principalOf stays undefined). createPlatformGuard builds none without the platform
// auth settings (production before S1-15m): the API still starts and AuthGuard refuses every
// platform route with 404 (fail closed, issue #238).
import type { Request } from 'express';
import type { ApiConfig } from '../../../platform/config/config.module.js';
import { withPlatform } from '../../../platform/db/index.js';
import { normalizeHost } from '../../../platform/tenant/host.js';
import { surfaceOf } from '../../../platform/tenant/tenant.js';
import { AccessTokenError } from '../../auth/token.service.js';
import type { PlatformRouteAccess } from './platform.decorator.js';
import { PlatformTokenService } from './platform-token.service.js';
import { isPlatformSessionActive } from './sessions.repository.js';

/** Who an authenticated Super Admin request acts for: from the verified token and the database. */
export interface PlatformPrincipal {
  readonly adminId: string;
  readonly sessionId: string;
}

const principals = new WeakMap<object, PlatformPrincipal>();

/** The principal PlatformGuard verified for `req`; undefined on an entry route or a tenant one. */
export const platformPrincipalOf = (req: object): PlatformPrincipal | undefined =>
  principals.get(req);

/** `served`, or why not: `expired` lets the client refresh; `refused` is every other failure. */
export type PlatformAuthentication = 'served' | 'expired' | 'refused';

type Verifier = Pick<PlatformTokenService, 'verify'>;
type PlatformRequest = Pick<Request, 'headers' | 'headersDistinct' | 'url'> & {
  readonly originalUrl?: string;
};

export class PlatformGuard {
  constructor(
    private readonly tokens: Verifier,
    private readonly platformHost: string,
  ) {}

  /** True when `req` is on the platform surface: a /platform/* path on the raw PLATFORM_HOST. */
  serves(req: PlatformRequest): boolean {
    const host = normalizeHost(req.headers.host, req.headersDistinct.host ?? []);
    const surface = surfaceOf(req.originalUrl ?? req.url ?? '');
    return host !== undefined && host === this.platformHost && surface === 'platform';
  }

  /** Authenticates a request AuthGuard already found on the platform surface (see the header). */
  async authenticate(
    req: object,
    mode: PlatformRouteAccess,
    token: string | undefined,
  ): Promise<PlatformAuthentication> {
    if (mode === 'platform-entry') return 'served';
    if (token === undefined) return 'refused';
    let sub: string;
    let sid: string;
    try {
      ({ sub, sid } = await this.tokens.verify(token));
    } catch (error) {
      if (!(error instanceof AccessTokenError)) throw error;
      return error.reason === 'expired' ? 'expired' : 'refused';
    }
    const active = await withPlatform((tx) => isPlatformSessionActive(tx, { sub, sid }));
    if (!active) return 'refused';
    principals.set(req, { adminId: sub, sessionId: sid });
    return 'served';
  }
}

/** The platform guard of an API with platform auth settings and a platform host; else none. */
export function createPlatformGuard(config: ApiConfig): PlatformGuard | undefined {
  const { platformAuth, platformHost } = config;
  if (platformAuth === undefined || platformHost === undefined) return undefined;
  return new PlatformGuard(new PlatformTokenService(config), platformHost);
}
