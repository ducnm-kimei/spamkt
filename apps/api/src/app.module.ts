import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { Controller, type DynamicModule, Get, Header, Module, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  type ApiConfig,
  ApiConfigModule,
  ConfigError,
  type Env,
  loadApiConfig,
  processEnv,
} from './platform/config/config.module.js';
import { DatabaseLifecycle } from './platform/db/index.js';
import { ProblemFilter } from './platform/errors/problem.filter.js';
import { HealthModule } from './platform/health/readiness.js';
import { loggerModule, NestLogger, requestLogging } from './platform/logger/http-logging.js';
import { type AppLogger, createLogger, type DestinationStream, LOG } from '@spamkt/logger';

export interface Liveness {
  status: 'ok';
}

/**
 * GET /healthz: public, tenant-free liveness probe for Caddy, Compose and the deploy check. It only
 * says the process serves HTTP; it reads no tenant data and touches no database, so it needs no
 * tenant context, permission or scope. Readiness (Postgres, Redis) is GET /readyz (HealthModule).
 */
@Controller()
export class HealthController {
  @Get('healthz')
  @Header('Cache-Control', 'no-store')
  liveness(): Liveness {
    return { status: 'ok' };
  }
}

// DatabaseLifecycle closes the spa_app pool on app.close() / shutdown signals; HealthModule (/readyz)
// destroys its open probe sockets first (onModuleDestroy, before the HTTP server closes).
@Module({
  imports: [HealthModule],
  controllers: [HealthController],
  providers: [DatabaseLifecycle],
})
export class AppModule {}

/** Fixed container port: Caddy, the Compose healthcheck and EXPOSE all use api:3000. */
export const API_PORT = 3000;

/**
 * Builds the HTTP application without listening, so main() and the tests share one setup. The
 * validated configuration is provided globally (API_CONFIG); tests pass an explicit one, a capture
 * logger and probe modules. One pino logger serves Nest, access lines and errors (problem+json).
 */
export async function createApp(
  config: ApiConfig,
  logger: AppLogger = createLogger(config.logLevel),
  modules: readonly (Type | DynamicModule)[] = [],
): Promise<NestExpressApplication> {
  const imports = [ApiConfigModule.forRoot(config), loggerModule(logger), ...modules];
  const root = { module: AppModule, imports };
  const app = await NestFactory.create<NestExpressApplication>(root, {
    logger: new NestLogger(logger),
    // Throw bootstrap errors to the caller instead of process.abort().
    abortOnError: false,
  });
  app.disable('x-powered-by');
  app.use(requestLogging(logger));
  app.useGlobalFilters(new ProblemFilter(logger));
  return app;
}

export interface MainOptions {
  env?: Env;
  /** Tests listen on 0 (an ephemeral port) and read the bound port from the server. */
  port?: number;
  /** Where the JSON log lines go (stdout by default; tests capture them). */
  destination?: DestinationStream;
  /** Builds the app (tests inject a failing step). */
  build?: (config: ApiConfig, logger: AppLogger) => Promise<NestExpressApplication>;
  /** Called with 1 after a failed startup; tests replace process.exit. */
  exit?: (code: number) => void;
}

/** A failed startup gives app.close() this long before exiting anyway. */
export const STARTUP_CLOSE_TIMEOUT_MS = 2_000;

/**
 * Process bootstrap, called only by main.ts. Validates the configuration, starts the HTTP server
 * and installs SIGTERM/SIGINT shutdown hooks (`docker stop`, Ctrl+C: Nest closes the server, then
 * re-raises the signal). A failed startup is reported as one JSON line, then whatever was built is
 * closed (bounded) and the process exits 1, so an open pool or socket never keeps it alive.
 */
export async function main({
  env = processEnv(),
  port = API_PORT,
  destination,
  build = createApp,
  exit = (code) => process.exit(code),
}: MainOptions = {}): Promise<NestExpressApplication | undefined> {
  let app: NestExpressApplication | undefined;
  let logger: AppLogger | undefined;
  try {
    const config = loadApiConfig(env);
    logger = createLogger(config.logLevel, destination);
    app = await build(config, logger);
    app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
    // No host: Node binds the unspecified address (dual-stack ::), reachable from other containers
    // and via both 127.0.0.1 and ::1 inside this one.
    await app.listen(port);
  } catch (error) {
    // Error type and code (and those of its causes) only, plus a ConfigError's variable names (never values).
    // Its own fatal-level logger: visible whatever LOG_LEVEL says; pino flushes it on exit.
    const variables = error instanceof ConfigError ? [...error.missing, ...error.invalid] : [];
    createLogger('fatal', destination).fatal(LOG.startupFailed, { err: error, variables });
    if (app !== undefined) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STARTUP_CLOSE_TIMEOUT_MS);
      });
      await Promise.race([app.close().catch(() => undefined), timeout]);
      clearTimeout(timer);
    }
    exit(1);
    return undefined;
  }
  // Outside the try: a logging problem here is not a failed startup.
  const bound = (app.getHttpServer().address() as AddressInfo).port;
  logger.info(LOG.listening, { port: bound });
  return app;
}
