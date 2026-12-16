// Customer-portal session guard (S11-03b; CLAUDE.md invariants 1, 7). Separate from the staff
// AuthGuard: it reads ONLY the spa_portal cookie (never Authorization), digests it and resolves the
// session in the Host's tenant on every request (revocation, expiry, tenant suspension/cutoff and a
// merged customer take effect at once). Refusals are one 401 PORTAL_SESSION_INVALID that does not
// say which check failed; a portal that is unavailable (plan, setting, suspension) is a 404 that
// keeps the cookie, so the session works again when the portal comes back.
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  UseGuards,
} from '@nestjs/common';
import {
  PORTAL_AUTH_ERROR_CODES,
  PORTAL_ERROR_CODES,
  PORTAL_SESSION_COOKIE,
  PORTAL_SESSION_COOKIE_PATH,
} from '@spamkt/shared';
import type { CookieOptions, Request, Response } from 'express';
import { API_CONFIG, type ApiConfig } from '../../../platform/config/config.module.js';
import { withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { guarded } from '../../../platform/http/request.js';
import { tenantIdOf } from '../../../platform/tenant/tenant.js';
import { portalState } from '../portal-gate.js';
import { digestSecretToken } from './customer-proof-crypto.js';
import { resolveSession, touchSession } from './customer-session.repository.js';

/** Who a portal request acts for: from the cookie digest and the database, never from a body. */
export interface CustomerPrincipal {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly accountId: string;
  readonly customerId: string;
}

const principals = new WeakMap<object, CustomerPrincipal>();

/** The principal CustomerSessionGuard verified for `req`; undefined before the guard. */
export const customerPrincipalOf = (req: object): CustomerPrincipal | undefined =>
  principals.get(req);

/** Marks a route as served only with a live customer session. */
export const CustomerSession = (): MethodDecorator & ClassDecorator =>
  UseGuards(CustomerSessionGuard);

/** Host-only, HttpOnly cookie scoped to the portal API; Secure follows the staff refresh cookie. */
export const portalCookieOptions = (config: ApiConfig): CookieOptions => ({
  path: PORTAL_SESSION_COOKIE_PATH,
  httpOnly: true,
  sameSite: 'lax',
  secure: config.auth!.refreshCookie.secure,
});

export const clearPortalCookie = (res: Response, config: ApiConfig): void => {
  res.clearCookie(PORTAL_SESSION_COOKIE, portalCookieOptions(config));
};

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The one spa_portal value of the Cookie header lines; undefined when absent, repeated or malformed
 * (headersDistinct: Node would join repeated headers). */
function sessionToken(req: Pick<Request, 'headersDistinct'>): string | undefined {
  const values: string[] = [];
  for (const line of req.headersDistinct.cookie ?? []) {
    for (const pair of line.split(';')) {
      const at = pair.indexOf('=');
      if (at > 0 && pair.slice(0, at).trim() === PORTAL_SESSION_COOKIE)
        values.push(pair.slice(at + 1).trim());
    }
  }
  return values.length === 1 && TOKEN.test(values[0]!) ? values[0] : undefined;
}

@Injectable()
export class CustomerSessionGuard implements CanActivate {
  constructor(@Inject(API_CONFIG) private readonly config: ApiConfig) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return false;
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const tenantId = tenantIdOf(req);
    if (tenantId === undefined) throw new AppException(404, PORTAL_ERROR_CODES.PORTAL_UNAVAILABLE);
    const refuse = () => {
      clearPortalCookie(res, this.config);
      return new AppException(401, PORTAL_AUTH_ERROR_CODES.PORTAL_SESSION_INVALID);
    };
    const token = sessionToken(req);
    if (token === undefined) throw refuse();
    const outcome = await guarded(
      withTenant(tenantId, async (tx) => {
        if ((await portalState(tx)) !== 'available') return 'unavailable' as const;
        const session = await resolveSession(tx, digestSecretToken(token));
        if (session) await touchSession(tx, session.sessionId);
        return session ?? ('invalid' as const);
      }),
    );
    if (outcome === 'unavailable')
      throw new AppException(404, PORTAL_ERROR_CODES.PORTAL_UNAVAILABLE);
    if (outcome === 'invalid') throw refuse();
    principals.set(req, {
      tenantId,
      sessionId: outcome.sessionId,
      accountId: outcome.accountId,
      customerId: outcome.customerId,
    });
    return true;
  }
}
