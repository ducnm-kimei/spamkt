// Route walkers of the route-invariant tests (access modes, platform prefix). Handlers are found as
// Nest's RouterExplorer finds them: every method with route metadata along the controller's
// prototype chain (MetadataScanner), so inherited handlers count. mountedRoutes() reads what a built
// app actually registered: every controller of every module (exported or not) and, as a cross
// check, the routes the Express router holds.
import 'reflect-metadata';
import type { INestApplication, Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { MetadataScanner, ModulesContainer } from '@nestjs/core';

/** RequestMethod's order (@nestjs/common). */
const VERBS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD', 'SEARCH'];

export interface ControllerRoute {
  /** `GET /dev/push/test`: verb and the joined path, no trailing slash. */
  readonly route: string;
  readonly verb: string;
  readonly path: string;
  readonly handler: object;
  readonly controller: Type;
}

const paths = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value ?? '']).map(String);

/** `/a/b` from path parts: one slash between parts, none trailing (except the root). */
export const joinPath = (...parts: string[]) =>
  `/${parts.join('/')}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1');

/** Every route of a controller class (empty for a class without @Controller). */
export function controllerRoutes(controller: Type): ControllerRoute[] {
  if (!Reflect.hasMetadata(PATH_METADATA, controller)) return [];
  const proto = controller.prototype as Record<string, object>;
  return new MetadataScanner().getAllMethodNames(proto).flatMap((name) => {
    const handler = proto[name]!;
    if (!Reflect.hasMetadata(PATH_METADATA, handler)) return [];
    const verb = VERBS[Reflect.getMetadata(METHOD_METADATA, handler) as number] ?? '?';
    return paths(Reflect.getMetadata(PATH_METADATA, controller)).flatMap((base) =>
      paths(Reflect.getMetadata(PATH_METADATA, handler)).map((sub) => {
        const path = joinPath(base, sub);
        return { route: `${verb} ${path}`, verb, path, handler, controller };
      }),
    );
  });
}

/** The routes `app` (initialized) registered, and the `VERB /path` set its Express router holds. */
export function mountedRoutes(app: INestApplication): {
  routes: ControllerRoute[];
  express: string[];
} {
  const routes = [...app.get(ModulesContainer).values()].flatMap((module) =>
    [...module.controllers.values()].flatMap((wrapper) =>
      controllerRoutes(wrapper.metatype as Type),
    ),
  );
  type Layer = { route?: { path: string; methods: Record<string, boolean> } };
  const { router } = app.getHttpAdapter().getInstance() as { router: { stack: Layer[] } };
  const express = router.stack.flatMap(({ route }) =>
    route === undefined
      ? []
      : Object.keys(route.methods).map((m) => `${m.toUpperCase()} ${joinPath(route.path)}`),
  );
  return { routes, express: [...new Set(express)].sort() };
}
