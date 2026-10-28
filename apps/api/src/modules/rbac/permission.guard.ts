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
//     from Redis alone; the outage is reported by AuthGuard's rate-limited warn, whose session check
//     reads the same database just before); any other failure propagates (a logged 500).
// On success the Scope of that permission is bound to the request server side: the handler builds
// its repository access with scopeAccessOf(req), so lists, counts and details use the scope this
// guard checked (S1-08e: out of scope or another tenant = the same 404, never 403).
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { API_ERROR_CODES, type Permission, type Scope, scopeOf } from '@spamkt/shared';
import { AppException } from '../../platform/errors/problem.filter.js';
import { routePermissionOfContext } from '../../platform/security/route-access.js';
import { isDatabaseUnavailable, principalOf } from '../auth/auth.guard.js';
import type { PermissionsService } from './permissions.service.js';
import { type ScopeAccess, verifiedScope } from './scope-sql.js';

/** The `code` of a missing functional permission (permissions.md §5). */
export const PERMISSION_DENIED = 'PERMISSION_DENIED';

/** Retry-After (s) of the permission check's 503. */
export const PERMISSION_CHECK_RETRY_AFTER_S = 5;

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
 * The repository access (scopedWhere) of the permission the guard checked for `req`, narrowed by
 * the UI branch filter: parseBranchFilter(query value) at the request boundary (undefined: all
 * branches; never pass an empty list for "all"). Throws on a request no PermissionGuard granted:
 * a handler of another mode has no scope to use (a 500, never an unscoped query).
 */
export function scopeAccessOf(req: object, branchFilter?: readonly string[]): ScopeAccess {
  const grant = grants.get(req);
  if (grant === undefined) throw new TypeError('no permission was checked for this request');
  return { userId: grant.userId, scope: grant.scope, branchFilter };
}

const denied = () => new AppException(403, PERMISSION_DENIED);

export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly permissions: Pick<PermissionsService, 'effectivePermissions'>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const permission = routePermissionOfContext(this.reflector, context);
    if (permission === undefined) return true;
    // AuthGuard refuses every non-HTTP permission route; never reached otherwise.
    if (context.getType() !== 'http') return false;
    const req = context.switchToHttp().getRequest<object>();
    // AuthGuard binds a principal before any permission route runs: none is a wiring bug.
    const principal = principalOf(req);
    if (principal === undefined) throw denied();
    let effective;
    try {
      effective = await this.permissions.effectivePermissions(principal.tenantId, principal.userId);
    } catch (error) {
      if (!isDatabaseUnavailable(error)) throw error;
      throw new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, undefined, {
        retryAfter: PERMISSION_CHECK_RETRY_AFTER_S,
        quiet: true,
      });
    }
    const scope = effective === undefined ? undefined : scopeOf(effective, permission);
    if (scope === undefined) throw denied();
    // Checked once here; scopedWhere uses it without parsing it again (frozen: cannot change).
    grants.set(req, { permission, userId: principal.userId, scope: verifiedScope(scope) });
    return true;
  }
}
