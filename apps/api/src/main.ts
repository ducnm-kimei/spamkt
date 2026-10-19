// apps/api entry point. Importing this module has no side effects (tests import it): the server
// starts only when the file is executed directly (`node dist/main.js`, or the dev image's SWC
// command on src/main.ts). The pino logger and the `role=api|worker` switch come later (S0-04b+).
import { realpathSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp } from './app.module.js';
import { ConfigError, type Env, loadApiConfig, processEnv } from './platform/config/environment.js';

export interface MainOptions {
  env?: Env;
  /** Receives each JSON log line; `error` lines go to stderr by default, the others to stdout. */
  write?: (line: string, error: boolean) => void;
}

const defaultWrite = (line: string, error: boolean) =>
  (error ? process.stderr : process.stdout).write(line);

/**
 * Validates the configuration, starts the HTTP server and installs SIGTERM/SIGINT shutdown hooks
 * (`docker stop`, Ctrl+C: Nest closes the server, then re-raises the signal). Returns the app, or
 * undefined after reporting a failure; the caller decides the exit code.
 */
export async function main({ env = processEnv(), write = defaultWrite }: MainOptions = {}): Promise<
  NestExpressApplication | undefined
> {
  let app: NestExpressApplication | undefined;
  try {
    const config = loadApiConfig(env);
    app = await createApp(config);
    app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
    // No host: Node binds the unspecified address (dual-stack ::), reachable from other containers
    // and via both 127.0.0.1 and ::1 inside this one.
    await app.listen(config.port);
    write(`${JSON.stringify({ service: 'api', msg: 'listening', port: config.port })}\n`, false);
    return app;
  } catch (error) {
    // A ConfigError names variables only. Anything else keeps its stack and `cause` chain; the
    // config is never part of an error, so no secret reaches this line.
    const err = error instanceof ConfigError ? error.message : inspect(error, { depth: 5 });
    write(`${JSON.stringify({ service: 'api', msg: 'startup failed', err })}\n`, true);
    await app?.close().catch(() => undefined);
    return undefined;
  }
}

/**
 * True when `argv1` (process.argv[1]) names the module at `moduleUrl`. Node realpath-resolves the
 * entry for import.meta.url and lets `node dist/main` omit the extension, so compare real paths and
 * also try the module's own extension. Same guard as apps/zalo-gateway/src/main.ts (apps do not
 * import each other; it moves to a shared package if a third entry point needs it).
 */
export function isDirectRun(argv1: string | undefined, moduleUrl: string): boolean {
  if (argv1 === undefined) return false;
  const self = realpathSync(fileURLToPath(moduleUrl));
  return [argv1, `${argv1}${extname(self)}`].some((candidate) => {
    try {
      return realpathSync(candidate) === self;
    } catch {
      return false; // no such file: not this module
    }
  });
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  if ((await main()) === undefined) process.exitCode = 1;
}
