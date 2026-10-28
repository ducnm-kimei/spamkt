// OpenAPI document of the real application, built offline: createApp() (the same modules, filters
// and controllers as production) without app.init() or listen(), so no lifecycle hook runs (the
// database pool is never opened, no readiness check) and no port is bound. The configuration is
// synthetic and validated by loadApiConfig: no secret, no ambient environment. Swagger UI is never
// mounted; the document is only written to apps/api/openapi.json by `make gen` (generate.ts).
// The development-only push check routes (S0-11c) are documented too, for apps/web's typed client:
// their module is added with an inert development configuration (no VAPID: no key file is read,
// the sender is never called). The application itself is built with NODE_ENV=test, so createApp
// registers nothing for them, as in production.
// Answers of the request pipeline, not of a controller, are declared here once and merged into
// every operation they apply to (withPipelineResponses): TenantMiddleware's 404/503 on every
// operation but the probes' GET/HEAD (the routes it skips), SameOriginGuard's 403/415 on every
// unsafe method not marked exempt, AuthGuard's 401 and the bearer requirement on every operation
// not marked @Public() / @PlatformAuthEntry() (S1-07i): the tenant bearer by default, the platform
// bearer (a Super Admin token of its own) on @Platform() ones (S1-15m); @RequirePermission() ones
// (S1-08h) get the tenant bearer, the 401 and PermissionGuard's 403 naming their permission and
// 503
// (x-permission, dropped from operations whose own mode overrides a class-level one). An
// operation's own answer
// with the same status keeps its description first and its headers win; the pipeline cause is
// appended to it.
import type { DynamicModule, INestApplication, Type } from '@nestjs/common';
import {
  DocumentBuilder,
  type OpenAPIObject,
  type OperationObject,
  type ReferenceObject,
  type ResponseObject,
  SwaggerModule,
} from '@nestjs/swagger';
import { API_ERROR_CODES, AUTH_ERROR_CODES } from '@spamkt/shared';
import { createLogger } from '@spamkt/logger';
import { createApp } from '../../app.module.js';
import { DevPushModule } from '../../modules/push/dev-push.module.js';
import { PERMISSION_DENIED } from '../../modules/rbac/permission.guard.js';
import { type Env, loadApiConfig } from '../config/config.module.js';
import { PROBE_ROUTES } from '../logger/http-logging.js';
import { ROUTE_ACCESS_EXTENSION, ROUTE_PERMISSION_EXTENSION } from '../security/route-access.js';
import { SAFE_METHODS, SAME_ORIGIN_EXEMPT_EXTENSION } from '../security/same-origin.guard.js';
import { TENANT_UNAVAILABLE } from '../tenant/tenant.js';
import { problemResponse, RETRY_AFTER_HEADER, SHARED_MODELS } from './dto.js';

/**
 * Generation-only environment. NODE_ENV=test uses the built-in dev master key; DB_PASSWORD is a
 * placeholder because nothing connects, and .invalid hosts (RFC 6761) never resolve if something
 * ever tried.
 */
export const OPENAPI_ENV: Env = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DB_HOST: 'openapi-generation.invalid',
  DB_PASSWORD: 'openapi-generation-placeholder',
  REDIS_HOST: 'openapi-generation.invalid',
};

/** Fixed metadata: no timestamp, hostname or environment-derived server URL. */
export const OPENAPI_INFO = {
  title: 'spamkt API',
  version: '0.0.0',
  description: 'Generated from apps/api by `make gen`; do not edit apps/api/openapi.json by hand.',
} as const;

/** TenantMiddleware's answers. HOST_LOOKUP_FAILED / HOST_LOOKUP_BUSY are internal causes (logs
 * only): the wire code stays the sanitized SERVICE_UNAVAILABLE. */
export const TENANT_RESPONSES: Readonly<Record<number, ResponseObject>> = {
  404: problemResponse(
    `Tenant resolution: the Host names no tenant (${API_ERROR_CODES.TENANT_NOT_FOUND}).`,
  ),
  503: problemResponse(
    `Tenant resolution unavailable: ${API_ERROR_CODES.SERVICE_UNAVAILABLE} (directory lookup ` +
      'failed or busy; internal causes HOST_LOOKUP_FAILED, HOST_LOOKUP_BUSY, never sent) or, in ' +
      `single_tenant, ${TENANT_UNAVAILABLE}; retry after Retry-After.`,
    { headers: RETRY_AFTER_HEADER('Seconds to wait before retrying tenant resolution.') },
  ),
};

/** SameOriginGuard's answers to an unsafe method. */
export const SAME_ORIGIN_RESPONSES: Readonly<Record<number, ResponseObject>> = {
  403: problemResponse(`Not a same-origin request (${API_ERROR_CODES.FORBIDDEN}).`),
  415: problemResponse(`Body not application/json (${API_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE}).`),
};

/** Security scheme name of the tenant access token (Authorization: Bearer). */
export const BEARER_SCHEME = 'bearer';

/** AuthGuard's answer on an authenticated operation (the default access mode). */
export const AUTH_RESPONSES: Readonly<Record<number, ResponseObject>> = {
  401: problemResponse(
    `Not authenticated: no, invalid or revoked access token, or one of another tenant ` +
      `(${AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED}); expired (${AUTH_ERROR_CODES.AUTH_TOKEN_EXPIRED}: ` +
      'refresh, then retry once).',
    {
      headers: {
        'WWW-Authenticate': {
          description: 'Bearer challenge (RFC 6750).',
          schema: { type: 'string' },
        },
      },
    },
  ),
};

/** PermissionGuard's answer on a @RequirePermission() operation needing `permission`. */
export const permissionResponses = (permission: string): Record<number, ResponseObject> => ({
  403: problemResponse(
    `The user lacks the functional permission ${permission} at every scope ` +
      `(${PERMISSION_DENIED}). A record outside their scope or tenant is ` +
      `${API_ERROR_CODES.NOT_FOUND} instead.`,
  ),
  503: problemResponse(
    `Permission check unavailable: ${API_ERROR_CODES.SERVICE_UNAVAILABLE} (the database could ` +
      'not be reached to load the permissions; never answered from a cache); retry after ' +
      'Retry-After.',
    { headers: RETRY_AFTER_HEADER('Seconds to wait before retrying the permission check.') },
  ),
});

/** Security scheme name of the Super Admin access token (@Platform() operations, S1-15m). */
export const PLATFORM_BEARER_SCHEME = 'platformBearer';

/** AuthGuard's answer on a @Platform() operation (the platform guard decides, S1-15l). */
export const PLATFORM_AUTH_RESPONSES: Readonly<Record<number, ResponseObject>> = {
  401: problemResponse(
    `Not authenticated: no, invalid or revoked platform access token, or a tenant one ` +
      `(${AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED}); expired ` +
      `(${AUTH_ERROR_CODES.AUTH_TOKEN_EXPIRED}: refresh, then retry once).`,
    { headers: AUTH_RESPONSES[401]!.headers! },
  ),
};

const PROBE_PATHS = new Set<string>(PROBE_ROUTES);
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

/** `operation`'s answer for `status` with `added` merged in (see the header). */
function merge(own: ResponseObject | ReferenceObject | undefined, added: ResponseObject) {
  if (own === undefined) return structuredClone(added);
  if ('$ref' in own) return own;
  const headers = { ...structuredClone(added.headers), ...own.headers };
  return {
    ...structuredClone(added),
    ...own,
    description: `${own.description} ${added.description}`,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

function addResponses(operation: OperationObject, added: Readonly<Record<number, ResponseObject>>) {
  for (const [status, response] of Object.entries(added)) {
    operation.responses[status] = merge(operation.responses[status], response);
  }
}

/** Merges the request pipeline's answers into the operations of `document` (in place). */
export function withPipelineResponses(document: OpenAPIObject): OpenAPIObject {
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of METHODS) {
      const operation = item[method];
      if (operation === undefined) continue;
      const safe = SAFE_METHODS.has(method.toUpperCase());
      const exempt =
        (operation as unknown as Record<string, unknown>)[SAME_ORIGIN_EXEMPT_EXTENSION] === true;
      if (!safe && !exempt) addResponses(operation, SAME_ORIGIN_RESPONSES);
      const extensions = operation as unknown as Record<string, unknown>;
      const access = extensions[ROUTE_ACCESS_EXTENSION];
      const permission = extensions[ROUTE_PERMISSION_EXTENSION];
      // A class-level @RequirePermission() tags every method; an overriding mode drops it.
      if (access !== 'permission') delete extensions[ROUTE_PERMISSION_EXTENSION];
      else if (typeof permission !== 'string') {
        throw new TypeError(
          `${method.toUpperCase()} ${path}: permission mode without x-permission`,
        );
      }
      if (access === undefined || access === 'authenticated' || access === 'permission') {
        operation.security = [{ [BEARER_SCHEME]: [] }];
        addResponses(operation, AUTH_RESPONSES);
        if (typeof permission === 'string' && access === 'permission') {
          addResponses(operation, permissionResponses(permission));
        }
      } else if (access === 'platform') {
        operation.security = [{ [PLATFORM_BEARER_SCHEME]: [] }];
        addResponses(operation, PLATFORM_AUTH_RESPONSES);
      }
      if (!(PROBE_PATHS.has(path) && (method === 'get' || method === 'head'))) {
        addResponses(operation, TENANT_RESPONSES);
      }
    }
  }
  return document;
}

/** The document of an application created but not initialized. */
export function documentOf(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle(OPENAPI_INFO.title)
    .setDescription(OPENAPI_INFO.description)
    .setVersion(OPENAPI_INFO.version)
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, BEARER_SCHEME)
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, PLATFORM_BEARER_SCHEME)
    .build();
  return withPipelineResponses(
    SwaggerModule.createDocument(app, config, { extraModels: SHARED_MODELS }),
  );
}

/** The documented development-only routes, with push unconfigured whatever the environment. */
function developmentModules(): DynamicModule[] {
  return [
    DevPushModule.register({
      nodeEnv: 'development',
      push: undefined,
      tenancy: { mode: 'multi_tenant' },
    }),
  ];
}

/**
 * Builds the application with the synthetic configuration and a silent logger, scans it, then
 * closes it, also when scanning fails. `modules` are added like createApp's (tests only).
 */
export async function createOpenApiDocument(
  modules: readonly (Type | DynamicModule)[] = [],
): Promise<OpenAPIObject> {
  const config = loadApiConfig(OPENAPI_ENV, { scrubSecrets: false });
  const app = await createApp(config, createLogger('silent'), [
    ...developmentModules(),
    ...modules,
  ]);
  try {
    return documentOf(app);
  } finally {
    await app.close();
  }
}

/** Recursively sorts object keys, so the output does not depend on decorator or scan order. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
  );
}

/** Deterministic JSON text (sorted keys, 2-space indent, final newline); Prettier formats it after. */
export function serializeOpenApi(document: OpenAPIObject): string {
  return `${JSON.stringify(sortKeys(document), null, 2)}\n`;
}
