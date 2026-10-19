import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { ConsoleLogger, Controller, Get, Header, Module } from '@nestjs/common';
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
import { CryptoModule } from './platform/crypto/crypto.module.js';
import { DatabaseLifecycle } from './platform/db/index.js';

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

// DatabaseLifecycle closes the spa_app pool on app.close() / shutdown signals.
@Module({
  imports: [CryptoModule],
  controllers: [HealthController],
  providers: [DatabaseLifecycle],
})
export class AppModule {}

/** Fixed container port: Caddy, the Compose healthcheck and EXPOSE all use api:3000. */
export const API_PORT = 3000;

/**
 * Builds the HTTP application without listening, so main() and the tests share one setup. The
 * validated configuration is provided globally (API_CONFIG); tests pass an explicit one.
 * Until the pino logger arrives (S0-04b), Nest logs only errors, as JSON lines: unhandled handler
 * errors stay visible without a second, chatty logging path.
 */
export async function createApp(config: ApiConfig): Promise<NestExpressApplication> {
  const root = { module: AppModule, imports: [ApiConfigModule.forRoot(config)] };
  const app = await NestFactory.create<NestExpressApplication>(root, {
    logger: new ConsoleLogger({ json: true, logLevels: ['error', 'fatal'] }),
    // Throw bootstrap errors to the caller instead of process.abort().
    abortOnError: false,
  });
  app.disable('x-powered-by');
  return app;
}

export interface MainOptions {
  env?: Env;
  /** Tests listen on 0 (an ephemeral port) and read the bound port from the server. */
  port?: number;
  /** Receives each JSON log line; `error` lines go to stderr by default, the others to stdout. */
  write?: (line: string, error: boolean) => void;
  /** Builds the app (tests inject a failing step). */
  build?: (config: ApiConfig) => Promise<NestExpressApplication>;
  /** Called with 1 after a failed startup; tests replace process.exit. */
  exit?: (code: number) => void;
}

/** A failed startup gives app.close() this long before exiting anyway. */
export const STARTUP_CLOSE_TIMEOUT_MS = 2_000;

const defaultWrite = (line: string, error: boolean) =>
  (error ? process.stderr : process.stdout).write(line);

/**
 * Process bootstrap, called only by main.ts. Validates the configuration, starts the HTTP server
 * and installs SIGTERM/SIGINT shutdown hooks (`docker stop`, Ctrl+C: Nest closes the server, then
 * re-raises the signal). A failed startup is reported as one JSON line, then whatever was built is
 * closed (bounded) and the process exits 1, so an open pool or socket never keeps it alive.
 */
export async function main({
  env = processEnv(),
  port = API_PORT,
  write = defaultWrite,
  build = createApp,
  exit = (code) => process.exit(code),
}: MainOptions = {}): Promise<NestExpressApplication | undefined> {
  let app: NestExpressApplication | undefined;
  try {
    const config = loadApiConfig(env);
    app = await build(config);
    app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
    // No host: Node binds the unspecified address (dual-stack ::), reachable from other containers
    // and via both 127.0.0.1 and ::1 inside this one.
    await app.listen(port);
    const bound = (app.getHttpServer().address() as AddressInfo).port;
    const line = { service: 'api', msg: 'listening', port: bound, nodeEnv: config.nodeEnv };
    write(`${JSON.stringify(line)}\n`, false);
    return app;
  } catch (error) {
    // A ConfigError names variables only. Anything else keeps its stack and `cause` chain; the
    // password is a function in the config, so no secret can reach this line.
    const err = error instanceof ConfigError ? error.message : inspect(error, { depth: 5 });
    write(`${JSON.stringify({ service: 'api', msg: 'startup failed', err })}\n`, true);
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
}
