// HTTP side of the allowlist logger (@spamkt/logger): request correlation, one access line per request
// (method, route pattern, status, duration; never raw paths, queries, headers or bodies) and the
// Nest LoggerService adapter, which keeps no free text from Nest or application Logger calls.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DynamicModule, LoggerService } from '@nestjs/common';
import {
  type AppLogger,
  flushLogs,
  LOG,
  type Level,
  type LogFields,
  type LogMessage,
  REQUEST_ID,
} from '@spamkt/logger';

export const REQUEST_ID_HEADER = 'X-Request-Id';
/** Nest token of the app's AppLogger. */
export const LOGGER = Symbol('LOGGER');

type LoggedRequest = IncomingMessage & {
  id?: string;
  log?: AppLogger;
  baseUrl?: string;
  route?: { path?: unknown };
};

/** The matched route pattern (`/customers/:id`); a request no route matched is `/:unmatched`. */
export function routeOf(req: object): string {
  const { route, baseUrl = '' } = req as LoggedRequest;
  return typeof route?.path === 'string' ? `${baseUrl}${route.path}` : '/:unmatched';
}

/** The request id of `req`, set by requestLogging() (empty if the middleware did not run). */
export const requestIdOf = (req: object) => (req as LoggedRequest).id ?? '';

/** The logger of the current request (bound to its requestId), if any. */
const requestScope = new AsyncLocalStorage<AppLogger>();

/** Express middleware, installed before every route: correlation id + one access line. */
export function requestLogging(logger: AppLogger) {
  return (req: LoggedRequest, res: ServerResponse, next: () => void) => {
    const incoming = req.headers['x-request-id'];
    const id = typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.setHeader(REQUEST_ID_HEADER, id);
    const log = logger.child({ requestId: id });
    Object.assign(req, { id, log });
    const started = performance.now();
    res.once('close', () => {
      const { statusCode } = res;
      const aborted = !res.writableEnded; // the client went away first
      const route = routeOf(req);
      // Liveness probes (every few seconds) are logged only when they fail.
      if (route === '/healthz' && statusCode < 400 && !aborted) return;
      const level = statusCode >= 500 ? 'error' : statusCode >= 400 || aborted ? 'warn' : 'info';
      log[level](LOG.requestCompleted, {
        ...{ method: req.method, route, statusCode, durationMs: performance.now() - started },
        event: aborted ? 'request.aborted' : undefined,
      });
    });
    requestScope.run(log, next);
  };
}

const STACK = /\n\s+at /;
/** Nest's own lines, by context: bootstrap chatter is debug; no Nest text is ever kept. */
const NEST: Record<string, [LogMessage, Level?]> = {
  InstanceLoader: [LOG.nestBootstrap, 'debug'],
  RoutesResolver: [LOG.nestBootstrap, 'debug'],
  RouterExplorer: [LOG.nestBootstrap, 'debug'],
  NestFactory: [LOG.nestBootstrap, 'debug'],
  NestApplication: [LOG.nestStarted],
  ExceptionHandler: [LOG.nestException],
};

/** Nest LoggerService: keeps the context, the level and error fields of an Error/object argument
 * (or frames of a stack string, as in `logger.error(err.message, err.stack)`); text is dropped. */
export class NestLogger implements LoggerService {
  constructor(private readonly logger: AppLogger) {}

  log = (message: unknown, ...params: unknown[]) => this.write('info', [message, ...params]);
  error = (message: unknown, ...params: unknown[]) => this.write('error', [message, ...params]);
  warn = (message: unknown, ...params: unknown[]) => this.write('warn', [message, ...params]);
  debug = (message: unknown, ...params: unknown[]) => this.write('debug', [message, ...params]);
  verbose = (message: unknown, ...params: unknown[]) => this.write('trace', [message, ...params]);
  fatal = (message: unknown, ...params: unknown[]) => this.write('fatal', [message, ...params]);

  private write(level: Level, args: unknown[]) {
    const last = args.length > 1 ? args.at(-1) : undefined;
    const context = typeof last === 'string' && !STACK.test(last) ? last : undefined;
    const thrown = args.find((a) => Object(a) === a || (typeof a === 'string' && STACK.test(a)));
    const err = typeof thrown === 'string' ? { stack: thrown } : thrown;
    const [msg, quiet] = (context && Object.hasOwn(NEST, context) && NEST[context]) || [
      LOG.nestLog,
    ];
    const fields: LogFields = { context, err };
    (requestScope.getStore() ?? this.logger).write(
      level === 'info' ? (quiet ?? level) : level,
      msg,
      fields,
    );
  }
}

class LoggerModule {}
/** Global (so it shuts down last): provides LOGGER and flushes stdout at shutdown, because Nest
 * re-raises SIGTERM/SIGINT after the hooks and pino's exit-time flush never runs. */
export const loggerModule = (logger: AppLogger): DynamicModule => ({
  module: LoggerModule,
  global: true,
  providers: [
    { provide: LOGGER, useValue: logger },
    { provide: 'LOG_FLUSH', useValue: { onApplicationShutdown: () => flushLogs(logger) } },
  ],
  exports: [LOGGER],
});
