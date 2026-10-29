// Functional permission check of every @RequirePermission() route (S1-08h; permissions.md §4, §5;
// US-TEN-17; CLAUDE.md invariant 2). Global, registered by createApp right AFTER AuthGuard
// (SameOriginGuard, AuthGuard, PermissionGuard, then controller guards and the handler):
//   - any other access mode passes through untouched (AuthGuard already decided it);
//   - a permission route uses ONLY the principal AuthGuard verified and bound to the request
//     (principalOf): never a header, parameter or body field names the tenant or the user;
//   - the user's current effective permissions come from PermissionsService (the RBAC version in
//     PostgreSQL is the authority, Redis only a validated cache): a permission absent from them, at
//     every scope, is 403 PERMISSION_DENIED, and the handler (and so any repository) never runs;
//   - the database unreachable is a quiet 503 with Retry-After (never a grant: nothing is served
//     from Redis alone), warned at most once a minute with a count (PERMISSION_CHECK_UNAVAILABLE);
//     any other failure propagates (a logged 500), and so does a missing principal (a wiring bug:
//     this guard ran without AuthGuard before it), never a user-facing 403.
// On success the Scope of that permission is bound to the request server side: the handler builds
// its repository access with scopeAccessOf(req, permission), naming the permission its repository
// needs, which must be the one checked (a 500 otherwise: a class-level grant never stands in for a
// stricter one such as customer.export), so lists, counts and details use the scope this guard
// checked (S1-08e: out of scope or another tenant = the same 404, never 403).
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { type AppLogger, LOG } from '@spamkt/logger';
import { API_ERROR_CODES, type Permission, type Scope, scopeOf } from '@spamkt/shared';
import { AppException } from '../../platform/errors/problem.filter.js';
import { routePermissionOfContext } from '../../platform/security/route-access.js';
import { WARN_INTERVAL_MS } from '../../platform/tenant/host.js';
import { isDatabaseUnavailable, principalOf } from '../auth/auth.guard.js';
import type { PermissionsService } from './permissions.service.js';
import { type ScopeAccess, verifiedScope } from './scope-sql.js';

/** The `code` of a missing functional permission (permissions.md §5). */
export const PERMISSION_DENIED = 'PERMISSION_DENIED';

/** Retry-After (s) of the permission check's 503. */
export const PERMISSION_CHECK_RETRY_AFTER_S = 5;
/** The `code` of the rate-limited warn while permissions cannot be loaded from the database. */
export const PERMISSION_CHECK_UNAVAILABLE = 'PERMISSION_CHECK_UNAVAILABLE';

/** What the guard granted a request: the route's permission, for the verified user, at a scope. */
export interface PermissionGrant {
  readonly permission: Permission;
  readonly userId: string;
  readonly scope: Scope;
}

const grants = new WeakMap<object, PermissionGrant>();

/** The grant PermissionGuard bound to `req`; undefined on a route without @RequirePermission(). */
export const permissionGrantOf = (req: object): PermissionGrant | undefined => grants.get(req);

/**
 * The repository access (scopedWhere) of `permission`, the one the caller's repository needs,
 * narrowed by the UI branch filter (parseBranchFilter(req.query) at the request boundary;
 * undefined: all branches, never an empty list). Throws (a 500, never an unscoped or
 * wrongly scoped query) when PermissionGuard checked no permission for `req` or another one.
 */
export function scopeAccessOf(
  req: object,
  permission: Permission,
  branchFilter?: readonly string[],
): ScopeAccess {
  const grant = grants.get(req);
  if (grant === undefined) throw new TypeError('no permission was checked for this request');
  if (grant.permission !== permission) {
    throw new TypeError('the route checked another permission than the repository needs');
  }
  // Frozen like the grant: a handler cannot swap in another (unverified) scope.
  return Object.freeze({
    userId: grant.userId,
    scope: grant.scope,
    branchFilter: branchFilter === undefined ? undefined : Object.freeze([...branchFilter]),
  });
}

const denied = () => new AppException(403, PERMISSION_DENIED);

/**
 * The quiet 503 + Retry-After of a permission read that needs an unreachable database, with a warn
 * (fixed code, count, no PII) at most once a minute. Shared by PermissionGuard and GET /me.
 */
export class PermissionUnavailable {
  /** 503s answered since the last (rate-limited) warn. */
  private unavailable = { at: -Infinity, count: 0 };

  constructor(private readonly logger?: Pick<AppLogger, 'warn'>) {}

  error(): AppException {
    this.unavailable.count++;
    const now = performance.now();
    if (now - this.unavailable.at >= WARN_INTERVAL_MS) {
      const { count } = this.unavailable;
      this.logger?.warn(LOG.permissionCheckDegraded, { code: PERMISSION_CHECK_UNAVAILABLE, count });
      this.unavailable = { at: now, count: 0 };
    }
    return new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, undefined, {
      retryAfter: PERMISSION_CHECK_RETRY_AFTER_S,
      quiet: true,
    });
  }
}

export class PermissionGuard implements CanActivate {
  private readonly unavailable: PermissionUnavailable;

  constructor(
    private readonly reflector: Reflector,
    private readonly permissions: Pick<PermissionsService, 'effectivePermissions'>,
    logger?: Pick<AppLogger, 'warn'>,
  ) {
    this.unavailable = new PermissionUnavailable(logger);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const permission = routePermissionOfContext(this.reflector, context);
    if (permission === undefined) return true;
    // AuthGuard refuses every non-HTTP permission route; never reached otherwise.
    if (context.getType() !== 'http') return false;
    const req = context.switchToHttp().getRequest<object>();
    // AuthGuard binds a principal before any permission route runs: none is a wiring bug (500).
    const principal = principalOf(req);
    if (principal === undefined) throw new Error('PermissionGuard ran without a principal');
    let effective;
    try {
      effective = await this.permissions.effectivePermissions(principal.tenantId, principal.userId);
    } catch (error) {
      if (!isDatabaseUnavailable(error)) throw error;
      throw this.unavailable.error();
    }
    const scope = effective === undefined ? undefined : scopeOf(effective, permission);
    if (scope === undefined) throw denied();
    // Checked once here; scopedWhere uses it without parsing it again. The grant and its scope are
    // frozen, so neither the handler nor permissionGrantOf's callers can replace or widen them.
    const grant = { permission, userId: principal.userId, scope: verifiedScope(scope) };
    grants.set(req, Object.freeze(grant));
    return true;
  }
}
