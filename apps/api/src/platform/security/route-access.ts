// Route access metadata (S1-07h; US-TEN-01..03, US-RBAC route coverage, CLAUDE.md invariant 2),
// read by the global tenant AuthGuard (modules/auth/auth.guard.ts). Authentication is the DEFAULT:
// a route without metadata needs a valid tenant access token exactly like an @Authenticated() one.
// The modes form a closed union:
//   public         @Public(): no token; written on purpose (probes, login, refresh, dev push check)
//   authenticated  @Authenticated() or nothing: a tenant access token for the Host's tenant
//   platform       @Platform() (modules/platform/auth/platform.decorator.ts): the Super Admin
//                  API (/platform/*, PLATFORM_HOST only), authenticated by a platform access token
//                  through the platform guard (S1-15l), never by a tenant token.
//   platform-entry @PlatformAuthEntry(): a Super Admin authentication entry (login, refresh) on
//                  the platform surface: no access token, the handler protects itself. @Public()
//                  is never served on the platform surface.
// One metadata key holds one value per target, so a route has exactly one mode; a route's own
// decorator overrides its controller's (Reflector.getAllAndOverride), and a subclass inherits its
// parent controller's. Any other value throws: it is never treated as public. S1-08 adds
// @RequirePermission (an authenticated route that also needs a permission). This metadata grants
// nothing else: no same-origin exemption (@SameOriginExempt) and no tenant-free routing
// (TenantMiddleware decides that from the path).
import { applyDecorators, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { ApiExtension } from '@nestjs/swagger';

export const ROUTE_ACCESS = 'spamkt:route-access';

export const ROUTE_ACCESS_MODES = [
  'public',
  'authenticated',
  'platform',
  'platform-entry',
] as const;
export type RouteAccess = (typeof ROUTE_ACCESS_MODES)[number];

/** OpenAPI extension carrying the mode of an explicitly marked operation; absent = authenticated
 * (document.ts then adds the bearer requirement and the 401). */
export const ROUTE_ACCESS_EXTENSION = 'x-route-access';

/** Sets the one access mode of a route or controller (and its OpenAPI extension). */
export const markRouteAccess = (mode: RouteAccess): MethodDecorator & ClassDecorator =>
  applyDecorators(SetMetadata(ROUTE_ACCESS, mode), ApiExtension(ROUTE_ACCESS_EXTENSION, mode));

/** No access token needed: the route serves anonymous callers (it must protect itself). */
export const Public = (): MethodDecorator & ClassDecorator => markRouteAccess('public');

/** A valid tenant access token is needed and nothing more (the default, written for clarity). */
export const Authenticated = (): MethodDecorator & ClassDecorator =>
  markRouteAccess('authenticated');

/** The effective mode of a route: its own metadata, else its controller's (inherited too), else
 * 'authenticated'. Throws TypeError on a value that is not a mode. */
export function routeAccessOf(
  reflector: Reflector,
  targets: readonly [handler: object, controller: object],
): RouteAccess {
  const value = reflector.getAllAndOverride<unknown>(ROUTE_ACCESS, [...targets] as never);
  if (value === undefined) return 'authenticated';
  if (!(ROUTE_ACCESS_MODES as readonly unknown[]).includes(value)) {
    throw new TypeError('invalid route access metadata');
  }
  return value as RouteAccess;
}

/** routeAccessOf for the route an ExecutionContext runs. */
export const routeAccessOfContext = (reflector: Reflector, context: ExecutionContext) =>
  routeAccessOf(reflector, [context.getHandler(), context.getClass()]);
