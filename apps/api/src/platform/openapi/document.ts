// OpenAPI document of the real application, built offline: createApp() (the same modules, filters
// and controllers as production) without app.init() or listen(), so no lifecycle hook runs (the
// database pool is never opened, no readiness check) and no port is bound. The configuration is
// synthetic and validated by loadApiConfig: no secret, no ambient environment. Swagger UI is never
// mounted; the document is only written to apps/api/openapi.json by `make gen` (generate.ts).
// The development-only push check routes (S0-11c) are documented too, for apps/web's typed client:
// their module is added with an inert development configuration (no VAPID: no key file is read,
// the sender is never called). The application itself is built with NODE_ENV=test, so createApp
// registers nothing for them, as in production.
import type { DynamicModule, INestApplication, Type } from '@nestjs/common';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { createLogger } from '@spamkt/logger';
import { createApp } from '../../app.module.js';
import { DevPushModule } from '../../modules/push/dev-push.module.js';
import { type Env, loadApiConfig } from '../config/config.module.js';
import { SHARED_MODELS } from './dto.js';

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

/** The document of an application created but not initialized. */
export function documentOf(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle(OPENAPI_INFO.title)
    .setDescription(OPENAPI_INFO.description)
    .setVersion(OPENAPI_INFO.version)
    .build();
  return SwaggerModule.createDocument(app, config, { extraModels: SHARED_MODELS });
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
