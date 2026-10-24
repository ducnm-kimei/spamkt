// Route access metadata of the tenant API (S1-07h; US-TEN-01..03, US-RBAC route coverage, CLAUDE.md
// invariant 2). Authentication is the DEFAULT: a route without metadata needs a valid tenant access
// token exactly like an @Authenticated() one (AuthGuard, auth.guard.ts). @Public() is the only
// opt-out and must be written on purpose (probes, login, refresh, the development push check).
// One metadata key holds one value per target, so a controller or route has exactly one access
// mode; a route's own decorator overrides its controller's (an @Public() controller may still mark
// logout @Authenticated()). S1-08 adds @RequirePermission (an authenticated route that also needs a
// permission) and S1-15 @Platform for the Super Admin API: neither is an authentication bypass.
// This metadata grants nothing else: no same-origin exemption (@SameOriginExempt is separate) and
// no tenant-free routing (TenantMiddleware decides that from the path).
import { SetMetadata } from '@nestjs/common';

export const ROUTE_ACCESS = 'spamkt:route-access';

export const ROUTE_ACCESS_MODES = ['public', 'authenticated'] as const;
export type RouteAccess = (typeof ROUTE_ACCESS_MODES)[number];

/** No access token needed: the route serves anonymous callers (it must protect itself). */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(ROUTE_ACCESS, 'public');

/** A valid tenant access token is needed and nothing more (the default, written for clarity). */
export const Authenticated = (): MethodDecorator & ClassDecorator =>
  SetMetadata(ROUTE_ACCESS, 'authenticated');

/** The effective access mode of a route: its own metadata, else its controller's, else the
 * default 'authenticated'. Throws on a value that is not a mode (never treated as public). */
export function routeAccessOf(handler: object, controller: object): RouteAccess {
  const value: unknown =
    Reflect.getMetadata(ROUTE_ACCESS, handler) ?? Reflect.getMetadata(ROUTE_ACCESS, controller);
  if (value === undefined) return 'authenticated';
  if (!(ROUTE_ACCESS_MODES as readonly unknown[]).includes(value)) {
    throw new TypeError('invalid route access metadata');
  }
  return value as RouteAccess;
}
