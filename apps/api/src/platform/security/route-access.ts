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
//   permission     @RequirePermission('module.action') (S1-08h): an authenticated route (AuthGuard
//                  first) whose user must also hold that permission at some scope; the global
//                  PermissionGuard (modules/rbac/permission.guard.ts) checks it after AuthGuard,
//                  answers 403 PERMISSION_DENIED otherwise and hands the Scope to the handler.
// One metadata key holds one value per target, so a route has exactly one mode; a route's own
// decorator overrides its controller's (Reflector.getAllAndOverride), and a subclass inherits its
// parent controller's. Two declarations on the SAME target (method or class) throw when the class
// is defined, and so does a class-level declaration on a controller that inherits routes (Swagger
// would not document them with it; declare it on the parent or override them). Any other value
// throws when read: it is never treated as public. The route coverage
// test (test/auth/auth.guard.test.ts) requires an explicit declaration on every mounted route.
// This metadata grants nothing else: no same-origin exemption (@SameOriginExempt) and no
// tenant-free routing (TenantMiddleware decides that from the path).
import { applyDecorators, type ExecutionContext, SetMetadata } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import type { Reflector } from '@nestjs/core';
import { ApiExtension } from '@nestjs/swagger';
import { type Permission, permissionSchema } from '@spamkt/shared';

export const ROUTE_ACCESS = 'spamkt:route-access';

export const ROUTE_ACCESS_MODES = [
  'public',
  'authenticated',
  'platform',
  'platform-entry',
  'permission',
] as const;
export type RouteAccess = (typeof ROUTE_ACCESS_MODES)[number];

/** The stored value: a mode, or for `permission` the mode with its catalogue permission. */
export type RouteAccessDeclaration =
  | Exclude<RouteAccess, 'permission'>
  | { readonly mode: 'permission'; readonly permission: Permission };

/** OpenAPI extension carrying the mode of an explicitly marked operation; absent = authenticated
 * (document.ts then adds the bearer requirement and the 401). */
export const ROUTE_ACCESS_EXTENSION = 'x-route-access';

/** OpenAPI extension carrying the permission of a @RequirePermission() operation (document.ts
 * drops it from operations whose own mode overrides a class-level @RequirePermission()). */
export const ROUTE_PERMISSION_EXTENSION = 'x-permission';

/** True when `controller` inherits a route handler it does not override. */
function inheritsRoutes(controller: { prototype: object }): boolean {
  const seen = new Set(Object.getOwnPropertyNames(controller.prototype));
  let proto: object | null = Object.getPrototypeOf(controller.prototype) as object | null;
  for (; proto !== null && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (seen.has(name)) continue;
      seen.add(name);
      const value: unknown = Object.getOwnPropertyDescriptor(proto, name)?.value;
      if (typeof value === 'function' && Reflect.hasMetadata(PATH_METADATA, value)) return true;
    }
  }
  return false;
}

/** Refuses a second declaration on the same target and a class-level one over inherited routes. */
const assertSingleDeclaration = ((
  target: object,
  _key?: unknown,
  descriptor?: PropertyDescriptor,
) => {
  const holder = (descriptor === undefined ? target : descriptor.value) as object;
  if (Reflect.hasOwnMetadata(ROUTE_ACCESS, holder)) {
    throw new TypeError('a route or controller has exactly one access declaration');
  }
  if (descriptor === undefined && inheritsRoutes(target as { prototype: object })) {
    throw new TypeError('a class-level access declaration cannot cover inherited routes');
  }
}) as MethodDecorator & ClassDecorator;

/** Sets the one access declaration of a route or controller (and its OpenAPI extensions). */
const declare = (value: RouteAccessDeclaration): MethodDecorator & ClassDecorator =>
  applyDecorators(
    assertSingleDeclaration,
    SetMetadata(ROUTE_ACCESS, value),
    ApiExtension(ROUTE_ACCESS_EXTENSION, typeof value === 'string' ? value : value.mode),
    ...(typeof value === 'string'
      ? []
      : [ApiExtension(ROUTE_PERMISSION_EXTENSION, value.permission)]),
  );

/** Sets the one access mode of a route or controller (and its OpenAPI extension). */
export const markRouteAccess = (
  mode: Exclude<RouteAccess, 'permission'>,
): MethodDecorator & ClassDecorator => declare(mode);

/** No access token needed: the route serves anonymous callers (it must protect itself). */
export const Public = (): MethodDecorator & ClassDecorator => markRouteAccess('public');

/** A valid tenant access token is needed and nothing more (the default, written for clarity). */
export const Authenticated = (): MethodDecorator & ClassDecorator =>
  markRouteAccess('authenticated');

/** An authenticated route that also needs `permission` (a catalogue name: TypeError otherwise). */
export function RequirePermission(permission: Permission): MethodDecorator & ClassDecorator {
  const parsed = permissionSchema.safeParse(permission);
  if (!parsed.success) throw new TypeError('unknown permission');
  return declare({ mode: 'permission', permission: parsed.data });
}

type Targets = readonly [handler: object, controller: object];

/** The explicit declaration of a route: its own metadata, else its controller's (inherited too),
 * else undefined (the coverage test refuses that). Throws TypeError on an invalid value. */
export function routeDeclarationOf(
  reflector: Reflector,
  targets: Targets,
): RouteAccessDeclaration | undefined {
  const value = reflector.getAllAndOverride<unknown>(ROUTE_ACCESS, [...targets] as never);
  if (value === undefined) return undefined;
  if (typeof value === 'string' && value !== 'permission') {
    if ((ROUTE_ACCESS_MODES as readonly string[]).includes(value)) {
      return value as RouteAccessDeclaration;
    }
  } else if (typeof value === 'object' && value !== null) {
    const { mode, permission, ...rest } = value as Record<string, unknown>;
    const parsed = permissionSchema.safeParse(permission);
    if (mode === 'permission' && parsed.success && Object.keys(rest).length === 0) {
      return { mode, permission: parsed.data };
    }
  }
  throw new TypeError('invalid route access metadata');
}

/** The effective mode of a route: its declaration's, else 'authenticated'. Throws TypeError on a
 * value that is not a declaration. */
export function routeAccessOf(reflector: Reflector, targets: Targets): RouteAccess {
  const declared = routeDeclarationOf(reflector, targets) ?? 'authenticated';
  return typeof declared === 'string' ? declared : declared.mode;
}

/** The permission a route requires (@RequirePermission), or undefined for any other mode. */
export function routePermissionOf(reflector: Reflector, targets: Targets): Permission | undefined {
  const declared = routeDeclarationOf(reflector, targets);
  return typeof declared === 'object' ? declared.permission : undefined;
}

const targetsOf = (context: ExecutionContext): Targets => [
  context.getHandler(),
  context.getClass(),
];

/** routeAccessOf for the route an ExecutionContext runs. */
export const routeAccessOfContext = (reflector: Reflector, context: ExecutionContext) =>
  routeAccessOf(reflector, targetsOf(context));

/** routePermissionOf for the route an ExecutionContext runs. */
export const routePermissionOfContext = (reflector: Reflector, context: ExecutionContext) =>
  routePermissionOf(reflector, targetsOf(context));
