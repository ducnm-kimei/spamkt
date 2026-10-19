// apps/api entry point. S0-01d serves only the public liveness endpoint GET /healthz; config, the
// pino logger and the `role=api|worker` switch come with the platform modules (S0-04).
import { createApp } from './app.module.js';

/** Fixed container port: Caddy (S0-01h) forwards to api:3000. Not configurable until S0-04. */
const API_PORT = 3000;

try {
  const app = await createApp();
  // 0.0.0.0, not localhost: the server must be reachable from other containers.
  await app.listen(API_PORT, '0.0.0.0');
  process.stdout.write(`${JSON.stringify({ service: 'api', msg: 'listening', port: API_PORT })}\n`);
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `${JSON.stringify({ service: 'api', msg: 'startup failed', error: msg })}\n`,
  );
  process.exitCode = 1;
}
