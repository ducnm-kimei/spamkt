import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { Controller, Get, Header, Module, type Type } from '@nestjs/common';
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
import { ProblemFilter, problemErrorHandler } from './platform/errors/problem.filter.js';
import {
  createLogger,
  type DestinationStream,
  type Logger,
  NestPinoLogger,
  requestLogging,
} from './platform/logger/http-logging.js';

export interface Liveness {
  status: 'ok';
}

/**
 * GET /healthz: public, tenant-free liveness probe for Caddy, Compose and the deploy check. It only
 * says the process serves HTTP; it reads no tenant data and touches no database, so it needs no
 * tenant context, permission or scope. Readiness (DB, Redis) is a separate concern for later tasks.
 */
@Controller()
export class HealthController {
  @Get('healthz')
  @Header('Cache-Control', 'no-store')
  liveness(): Liveness {
    return { status: 'ok' };
  }
}

@Module({ controllers: [HealthController] })
export class AppModule {}

/** Fixed container port: Caddy, the Compose healthcheck and EXPOSE all use api:3000. */
export const API_PORT = 3000;

/**
 * Builds the HTTP application without listening, so main() and the tests share one setup. The
 * validated configuration is provided globally (API_CONFIG); tests pass an explicit one, may pass
 * a logger writing to a capture stream and extra modules (probe routes). Nest's own logs, the per-request access line and
 * 5xx errors all go through that one pino logger as JSON. Requests get an X-Request-Id before any
 * route; errors become application/problem+json, including those raised before Nest (bad JSON).
 */
export async function createApp(
  config: ApiConfig,
  logger: Logger = createLogger(config.logLevel),
  modules: readonly Type[] = [],
): Promise<NestExpressApplication> {
  const root = { module: AppModule, imports: [ApiConfigModule.forRoot(config), ...modules] };
  const app = await NestFactory.create<NestExpressApplication>(root, {
    logger: new NestPinoLogger(logger),
    // Throw bootstrap errors to the caller instead of process.abort().
    abortOnError: false,
  });
  app.disable('x-powered-by');
  app.use(...requestLogging(logger));
  app.useGlobalFilters(new ProblemFilter(logger));
  // Routes are registered on init; the error handler must come after them.
  await app.init();
  app.use(problemErrorHandler(logger));
  return app;
}

export interface MainOptions {
  env?: Env;
  /** Tests listen on 0 (an ephemeral port) and read the bound port from the server. */
  port?: number;
  /** Where the JSON log lines go (stdout by default; tests capture them). */
  destination?: DestinationStream;
  /** Builds the app (tests inject a failing step). */
  build?: (config: ApiConfig, logger: Logger) => Promise<NestExpressApplication>;
  /** Called with 1 after a failed startup; tests replace process.exit. */
  exit?: (code: number) => void;
}

/** A failed startup gives app.close() this long before exiting anyway. */
export const STARTUP_CLOSE_TIMEOUT_MS = 2_000;

/**
 * Process bootstrap, called only by main.ts. Validates the configuration, starts the HTTP server
 * and installs SIGTERM/SIGINT shutdown hooks (`docker stop`, Ctrl+C: Nest closes the server, then
 * re-raises the signal). A failed startup is reported as one JSON log line, then whatever was
 * built is closed (bounded) and the process exits 1, so an open pool or socket never keeps it alive.
 */
export async function main({
  env = processEnv(),
  port = API_PORT,
  destination,
  build = createApp,
  exit = (code) => process.exit(code),
}: MainOptions = {}): Promise<NestExpressApplication | undefined> {
  let app: NestExpressApplication | undefined;
  let logger: Logger | undefined;
  let config: ApiConfig;
  try {
    config = loadApiConfig(env);
    logger = createLogger(config.logLevel, destination);
    app = await build(config, logger);
    app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
    // No host: Node binds the unspecified address (dual-stack ::), reachable from other containers
    // and via both 127.0.0.1 and ::1 inside this one.
    await app.listen(port);
  } catch (error) {
    // A ConfigError names variables only. Anything else keeps its stack and `cause` chain; the
    // password is a function in the config, so no secret can reach this line.
    logger ??= createLogger('info', destination);
    if (error instanceof ConfigError) logger.fatal({ err: error.message }, 'startup failed');
    else logger.fatal({ err: error }, 'startup failed');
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
  logger.info({ port: bound, nodeEnv: config.nodeEnv }, 'listening');
  return app;
}
