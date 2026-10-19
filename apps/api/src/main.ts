// apps/api entry point. S0-01d serves only the public liveness endpoint GET /healthz; config, the
// pino logger and the `role=api|worker` switch come with the platform modules (S0-04).
import { inspect } from 'node:util';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp } from './app.module.js';

/** Fixed container port: Caddy (S0-01h) forwards to api:3000. Not configurable until S0-04. */
const API_PORT = 3000;

let app: NestExpressApplication | undefined;
try {
  app = await createApp();
  // Close the server cleanly on `docker stop` / Ctrl+C. Registered here, not in createApp(), so
  // tests never add process-wide signal listeners.
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
  // No host: Node binds the unspecified address (dual-stack ::), reachable from other containers
  // and via both 127.0.0.1 and ::1 inside this one.
  await app.listen(API_PORT);
  process.stdout.write(`${JSON.stringify({ service: 'api', msg: 'listening', port: API_PORT })}\n`);
} catch (error) {
  // inspect() keeps the stack and the `cause` chain.
  const err = inspect(error, { depth: 5 });
  process.stderr.write(`${JSON.stringify({ service: 'api', msg: 'startup failed', err })}\n`);
  await app?.close().catch(() => undefined);
  process.exit(1);
}
