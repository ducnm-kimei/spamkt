import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { HealthController } from './health.controller.js';

@Module({ controllers: [HealthController] })
export class AppModule {}

/**
 * Builds the HTTP application without listening, so main.ts and the tests share one setup.
 * Nest's own logger is off: the pino JSON logger arrives with the platform module (S0-04), and a
 * second, plain-text logging path must not appear in the meantime.
 */
export async function createApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: false,
    // Throw bootstrap errors to the caller instead of process.abort() with nothing logged.
    abortOnError: false,
  });
  app.disable('x-powered-by');
  // Close the server cleanly on SIGTERM/SIGINT (docker stop) instead of dropping connections.
  app.enableShutdownHooks();
  return app;
}
