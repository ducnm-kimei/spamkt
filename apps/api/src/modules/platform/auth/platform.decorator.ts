// Super Admin route access (S1-15l; US-ADM-01; CLAUDE.md invariants 1 (exception 3) and 2). Two
// modes of the one route access key (platform/security/route-access.ts), so a route still has
// exactly one declaration and a route's own decorator overrides its controller's:
//   @Platform()          the protected default of the Super Admin API: a valid platform access
//                        token for a live platform session of an active admin (PlatformGuard);
//   @PlatformAuthEntry() an authentication entry (login, refresh): no access token, the handler
//                        protects itself (password + TOTP, refresh cookie). Written on purpose.
// Neither grants anything outside the platform surface: the global AuthGuard serves them only on a
// /platform/* path whose raw Host is PLATFORM_HOST and that has no tenant (TenantMiddleware's host
// classification, rechecked), and refuses them otherwise with 404. Neither is ever a tenant route.
import { markRouteAccess, type RouteAccess } from '../../../platform/security/route-access.js';

export type PlatformRouteAccess = Extract<RouteAccess, 'platform' | 'platform-entry'>;

/** A Super Admin route: a platform access token is needed (the platform default). */
export const Platform = (): MethodDecorator & ClassDecorator => markRouteAccess('platform');

/** A Super Admin authentication entry: served without an access token on the platform surface. */
export const PlatformAuthEntry = (): MethodDecorator & ClassDecorator =>
  markRouteAccess('platform-entry');

/** Whether `mode` is one of the Super Admin modes above. */
export const isPlatformAccess = (mode: RouteAccess): mode is PlatformRouteAccess =>
  mode === 'platform' || mode === 'platform-entry';
