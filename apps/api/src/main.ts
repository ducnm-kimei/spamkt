// apps/api entry point. Importing this module has no side effects (tests import it): the server
// starts only when the file is executed directly (`node dist/main.js`, or the dev image's SWC
// command on src/main.ts). The pino logger and the `role=api|worker` switch come later (S0-04b+).
import { realpathSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp } from './app.module.js';
import {
  type ApiConfig,
  ConfigError,
  type Env,
  loadApiConfig,
  processEnv,
} from './platform/config/environment.js';

export interface MainOptions {
  env?: Env;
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
 * Validates the configuration, starts the HTTP server and installs SIGTERM/SIGINT shutdown hooks
 * (`docker stop`, Ctrl+C: Nest closes the server, then re-raises the signal). A failed startup is
 * reported as one JSON line, then whatever was built is closed (bounded) and the process exits 1,
 * so an open pool or socket can never keep a half-started process alive.
 */
export async function main({
  env = processEnv(),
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
    await app.listen(config.port);
    write(`${JSON.stringify({ service: 'api', msg: 'listening', port: config.port })}\n`, false);
    return app;
  } catch (error) {
    // A ConfigError names variables only. Anything else keeps its stack and `cause` chain; the
    // config is never part of an error, so no secret reaches this line.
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

if (isDirectRun(process.argv[1], import.meta.url)) await main();
