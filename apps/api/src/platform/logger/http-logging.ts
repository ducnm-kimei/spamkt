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
  isLogContext,
  isValidRequestId,
  UNMATCHED_ROUTE,
} from '@spamkt/logger';
import { REQUEST_ID_HEADER } from '@spamkt/shared';

/** Nest token of the app's AppLogger. */
export const LOGGER = Symbol('LOGGER');

type LoggedRequest = IncomingMessage & {
  id?: string;
  log?: AppLogger;
  baseUrl?: string;
  route?: { path?: unknown };
};

/** The matched route pattern (`/customers/:id`), or UNMATCHED_ROUTE: never the concrete path. */
export function routeOf(req: object): string {
  const { route, baseUrl = '' } = req as LoggedRequest;
  return typeof route?.path === 'string' ? `${baseUrl}${route.path}` : UNMATCHED_ROUTE;
}

/** Responses the server cut off after their headers were sent (see sendProblem). */
const serverDestroyed = new WeakSet<ServerResponse>();
/** Destroys a started response; its access line is an error, not a client abort. */
export function destroyResponse(res: ServerResponse): void {
  serverDestroyed.add(res);
  res.destroy();
}

/** Responses whose 5xx is expected and already reported elsewhere (rate-limited): a warn line. */
const expectedUnavailable = new WeakSet<object>();
/** Logs the access line of `res` as a warn, not an error (ProblemFilter's quiet 503s). */
export function markExpectedUnavailable(res: object): void {
  expectedUnavailable.add(res);
}

/** The request id of `req`, set by requestLogging() (empty if the middleware did not run). */
export const requestIdOf = (req: object) => (req as LoggedRequest).id ?? '';

/** The probe routes (/healthz liveness, /readyz readiness): tenant-free (TenantMiddleware skips
 * them), and logged only when they fail. The one list both use. */
export const PROBE_ROUTES = ['/healthz', '/readyz'] as const;
const PROBES = new Set<string>(PROBE_ROUTES);

/** The logger of the current request (bound to its requestId), if any. */
const requestScope = new AsyncLocalStorage<AppLogger>();

/** Express middleware, installed before every route: correlation id + one access line. */
export function requestLogging(logger: AppLogger) {
  return (req: LoggedRequest, res: ServerResponse, next: () => void) => {
    // A client id that is not a UUID (free text, a phone) is replaced: the effective one is echoed.
    const incoming = req.headers['x-request-id'];
    const id = isValidRequestId(incoming) ? incoming : randomUUID();
    res.setHeader(REQUEST_ID_HEADER, id);
    const log = logger.child({ requestId: id });
    Object.assign(req, { id, log });
    const started = performance.now();
    res.once('close', () => {
      const failed = serverDestroyed.has(res); // the server cut a started response
      const aborted = !failed && !res.writableEnded; // the client went away first
      const statusCode = failed ? 500 : res.statusCode;
      const route = routeOf(req);
      // Liveness/readiness probes (every few seconds) are logged only when they fail.
      if (PROBES.has(route) && statusCode < 400 && !aborted) return;
      // A probe's 503 (NOT_READY: a dependency is down, or shutdown) is expected: warn, not error.
      // So is a quiet 503 (markExpectedUnavailable: e.g. too many pending Host lookups).
      const notReady =
        (PROBES.has(route) || expectedUnavailable.has(res)) && statusCode === 503 && !failed;
      const level =
        statusCode >= 500 && !notReady ? 'error' : statusCode >= 400 || aborted ? 'warn' : 'info';
      const event = failed ? 'request.failed' : aborted ? 'request.aborted' : undefined;
      // req.log: the request's logger, with tenantId once TenantMiddleware bound it.
      (req.log ?? log)[level](LOG.requestCompleted, {
        ...{ method: req.method, route, statusCode, durationMs: performance.now() - started },
        event,
      });
    });
    requestScope.run(log, next);
  };
}

/**
 * Binds `fields` (the resolved tenantId, S0-09) to the rest of the request's logging: its access
 * line, ProblemFilter and Nest Logger calls made while handling it. Call from a middleware, in the
 * async context that goes on to call next().
 */
export function bindRequestLogger(req: object, fields: { tenantId: string }): void {
  const r = req as LoggedRequest;
  if (r.log === undefined) return;
  r.log = r.log.child(fields);
  requestScope.enterWith(r.log);
}

/** Nest's own lines, by context: bootstrap chatter is debug; no Nest text is ever kept. */
const NEST: Record<string, [LogMessage, Level?]> = {
  InstanceLoader: [LOG.nestBootstrap, 'debug'],
  RoutesResolver: [LOG.nestBootstrap, 'debug'],
  RouterExplorer: [LOG.nestBootstrap, 'debug'],
  NestFactory: [LOG.nestBootstrap, 'debug'],
  NestApplication: [LOG.nestStarted],
  ExceptionHandler: [LOG.nestException], // bootstrap failures (NestFactory)
  ExceptionsHandler: [LOG.nestException], // BaseExceptionFilter
};
/** An app `new Logger(context)` context: a class name such as `CustomerService` (owner, 20/10). Any
 * other trailing string is dropped, as it may be a message argument (`logger.warn('login failed',
 * username)`), i.e. free text. */
const APP_CONTEXT =
  /^[A-Z][A-Za-z0-9]{2,}(?:Service|Controller|Module|Processor|Gateway|Guard|Filter|Repository|Interceptor)$/;
/** Also a valid logger context (≤ 40 characters, few digits), so a kept context is never dropped. */
const isContext = (v: unknown): v is string =>
  typeof v === 'string' && (Object.hasOwn(NEST, v) || (APP_CONTEXT.test(v) && isLogContext(v)));

/** Nest LoggerService: keeps the context, the level and the type/code of an Error/object argument;
 * any text (a message, a stack string as in `logger.error(err.message, err.stack)`) is dropped. */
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
    const context = isContext(last) ? last : undefined;
    const err = args.find((a) => Object(a) === a);
    const [msg, quiet] = (context && Object.hasOwn(NEST, context) && NEST[context]) || [
      LOG.nestLog,
    ];
    // Any other trailing string is dropped and counted (null fails the context rule).
    const fields = { context: context ?? (typeof last === 'string' ? null : undefined), err };
    (requestScope.getStore() ?? this.logger).write(
      level === 'info' ? (quiet ?? level) : level,
      msg,
      fields as LogFields,
    );
  }
}

class LoggerModule {}
/** Global, so it shuts down last (Nest runs onApplicationShutdown in reverse distance order, and a
 * global module has the largest): provides LOGGER and flushes stdout after every other hook (the
 * pool end included), because Nest re-raises SIGTERM/SIGINT after the hooks and pino's exit-time
 * flush never runs. */
export const loggerModule = (logger: AppLogger): DynamicModule => ({
  module: LoggerModule,
  global: true,
  providers: [
    { provide: LOGGER, useValue: logger },
    // Awaited by Nest: the last line's async write completes before the signal is re-raised (#107).
    { provide: 'LOG_FLUSH', useValue: { onApplicationShutdown: () => flushLogs(logger) } },
  ],
  exports: [LOGGER],
});
