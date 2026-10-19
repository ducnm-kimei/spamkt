import 'reflect-metadata';
import { ConsoleLogger, Controller, Get, Header, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ApiConfigModule } from './platform/config/config.module.js';
import { type ApiConfig, loadApiConfig } from './platform/config/environment.js';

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

/**
 * Builds the HTTP application without listening, so main.ts and the tests share one setup. The
 * validated configuration is provided globally (API_CONFIG); tests pass their own instead of env.
 * Until the pino logger arrives with the platform module (S0-04), Nest logs only errors, as JSON
 * lines: unhandled handler errors stay visible without a second, chatty plain-text logging path.
 */
export async function createApp(
  config: ApiConfig = loadApiConfig(),
): Promise<NestExpressApplication> {
  const root = { module: AppModule, imports: [ApiConfigModule.forRoot(config)] };
  const app = await NestFactory.create<NestExpressApplication>(root, {
    logger: new ConsoleLogger({ json: true, logLevels: ['error', 'fatal'] }),
    // Throw bootstrap errors to the caller instead of process.abort().
    abortOnError: false,
  });
  app.disable('x-powered-by');
  return app;
}
