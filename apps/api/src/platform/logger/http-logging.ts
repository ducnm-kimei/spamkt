// Structured JSON logging (pino) and request correlation (definition-of-done §2, invariant 7). Access
// lines: method, route pattern, status, duration (never raw paths, queries, headers, bodies); every
// line of a request has its `requestId`; errors pass serializeError's allowlist. The DB password is
// a function in ApiConfig (never serialized). Each line then passes redactLine() (redact.ts).
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import type { DynamicModule, LoggerService } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { type DestinationStream, type Logger, pino } from 'pino';
import { pinoHttp } from 'pino-http';
import type { LogLevel } from '../config/config.module.js';
import { redact, redactLine } from './redact.js';

export type { DestinationStream, Logger } from 'pino';

export const REQUEST_ID_HEADER = 'X-Request-Id';
/** Accepted incoming ids: one value, 1–128 visible characters from a safe set (no spaces/commas). */
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const PARAMS = '\nparams:';

/** Allowlist for any thrown value (Error, plain object, non-Error cause, primitive): type, message,
 * stack, string code, causes; pg `detail`, SDK `config`, Drizzle's `params` (also cut out of its
 * message and stack) are dropped. Never throws (revoked Proxy, getter). */
export function serializeError(value: unknown, depth = 0): Record<string, unknown> {
  if (Object(value) !== value) return { type: typeof value, message: str(value) };
  try {
    const type =
      value instanceof Error ? value.name : String(Object(value).constructor?.name ?? 'Object');
    if (depth >= 4) return { type };
    const { message, stack, code, cause } = value as Record<string, unknown>;
    const nested = (e: unknown) => serializeError(e, depth + 1);
    const full = str(message) ?? '';
    const short = full.split(PARAMS)[0] ?? ''; // Drizzle: `Failed query: <sql>\nparams: <values>`
    const trace = str(stack)?.replace(full.slice(short.length), '').split(PARAMS)[0]; // and stack
    return {
      ...{ type, message: str(message) && short, stack: trace, code: str(code) },
      cause: cause === undefined ? undefined : nested(cause),
      errors: value instanceof AggregateError ? value.errors.slice(0, 10).map(nested) : undefined,
    };
  } catch {
    return { type: 'Unserializable' };
  }
}

/** stdout, buffered: flushed by pino on exit, by loggerModule on a signal. */
export const stdoutDestination = () => pino.destination({ dest: 1, sync: false });

type Flushable = Record<symbol, { flushSync?: () => void } | undefined>;
/** Synchronously writes out what `logger` still buffers; never throws (EAGAIN, destroyed stream). */
const flushLogs = (logger: Logger) => {
  try {
    (logger as unknown as Flushable)[pino.symbols.streamSym]?.flushSync?.();
  } catch {
    // The process is ending and stdout is gone or full: nothing better to do.
  }
};

export const LOGGER = Symbol('LOGGER');
class LoggerModule {}
/** Global (so it shuts down last): provides LOGGER and flushes stdout at shutdown, because Nest
 * re-raises SIGTERM/SIGINT after the hooks and pino's exit-time flush never runs. */
export const loggerModule = (logger: Logger): DynamicModule => ({
  module: LoggerModule,
  global: true,
  providers: [
    { provide: LOGGER, useValue: logger },
    { provide: 'LOG_FLUSH', useValue: { onApplicationShutdown: () => flushLogs(logger) } },
  ],
  exports: [LOGGER],
});

export function createLogger(
  level: LogLevel,
  destination: DestinationStream = stdoutDestination(),
): Logger {
  return pino(
    {
      level,
      base: { service: 'api' },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      serializers: { err: serializeError },
      hooks: {
        // Objects interpolated by %j/%o/%O end up as text in `msg`: their keys are redacted here,
        // once (Errors serialized, Maps/Sets converted, never throws); streamWrite then only
        // phone-masks that text. Strings and the merging object are left to streamWrite.
        logMethod(args, method) {
          const safe = args.map((a: unknown, i) =>
            i > 0 && typeof a === 'object' ? redact(a) : a,
          );
          method.apply(this, safe as Parameters<typeof method>);
        },
        // Every final line: merging object, `msg` and serialized errors included.
        streamWrite: redactLine,
      },
    },
    destination,
  );
}

type LoggedRequest = IncomingMessage & {
  id?: unknown;
  log?: Logger;
  originalUrl?: string;
  baseUrl?: string;
  route?: { path?: unknown };
  app?: { router?: { stack?: { route?: { path?: unknown } }[] } };
};

/** The route pattern; unmatched: `:param` per segment, except a first one that starts a route. */
export function routeOf(req: object): string {
  const { route, baseUrl = '', originalUrl, url = '', app } = req as LoggedRequest;
  if (typeof route?.path === 'string') return `${baseUrl}${route.path}`;
  const [, first = '', ...rest] = ((originalUrl ?? url).split('?')[0] ?? '').split('/');
  const known = app?.router?.stack?.some((l) => String(l.route?.path).split('/')[1] === first);
  return ['', known ? first : first && ':param', ...rest.map((s) => s && ':param')].join('/');
}

/** The request id of `req`, set by requestLogging() (empty if the middleware did not run). */
export const requestIdOf = (req: object) => String((req as LoggedRequest).id ?? '');

/** The logger of the current request (bound to its requestId), if any. */
const requestScope = new AsyncLocalStorage<Logger>();

/** Express middleware, installed before every route: correlation id + one access line. */
export function requestLogging(logger: Logger): RequestHandler[] {
  const access = (req: LoggedRequest, res: ServerResponse, val: { durationMs?: unknown }) => ({
    req: { method: req.method, route: routeOf(req) },
    res: { statusCode: res.statusCode },
    durationMs: val.durationMs,
    ...(!res.writableEnded && { aborted: true }), // the client went away first
  });
  const http = pinoHttp<LoggedRequest, ServerResponse>({
    logger,
    // req.log and the access line: logger.child({ requestId }) only, raw serializers off.
    quietReqLogger: true,
    quietResLogger: true,
    wrapSerializers: false,
    customAttributeKeys: { reqId: 'requestId', responseTime: 'durationMs' },
    genReqId: (req, res) => {
      const incoming = req.headers['x-request-id'];
      const ok = typeof incoming === 'string' && REQUEST_ID.test(incoming);
      const id = ok ? incoming : randomUUID();
      res.setHeader(REQUEST_ID_HEADER, id);
      return id;
    },
    customSuccessObject: access,
    customErrorObject: (req, res, _err, val) => access(req, res, val),
    customLogLevel: (req, { statusCode: status, writableEnded }, err) => {
      if (err !== undefined || status >= 500) return 'error';
      if (status >= 400 || !writableEnded) return 'warn';
      // Liveness probes (every few seconds) are logged only when they fail.
      return routeOf(req) === '/healthz' ? 'silent' : 'info';
    },
  });
  const scope = (req: Request, _res: Response, next: NextFunction) => {
    requestScope.run((req as LoggedRequest).log ?? logger, next);
  };
  return [http as unknown as RequestHandler, scope];
}

type Level = Exclude<LogLevel, 'silent'>;
const STACK = /\n\s+at /;
/** Debug: Nest's bootstrap info lines, and ExceptionHandler's (main() logs that failure as fatal). */
const NEST_BOOTSTRAP = /^(InstanceLoader|RoutesResolver|RouterExplorer|NestFactory)$/;

/** Nest LoggerService writing through pino, with the current request's requestId when there is one. */
export class NestPinoLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log = (message: unknown, ...params: unknown[]) => this.write('info', message, params);
  error = (message: unknown, ...params: unknown[]) => this.write('error', message, params);
  warn = (message: unknown, ...params: unknown[]) => this.write('warn', message, params);
  debug = (message: unknown, ...params: unknown[]) => this.write('debug', message, params);
  verbose = (message: unknown, ...params: unknown[]) => this.write('trace', message, params);
  fatal = (message: unknown, ...params: unknown[]) => this.write('fatal', message, params);

  /** As Nest's ConsoleLogger: 2+ args → a trailing string is the context; error() then takes a
   * trailing stack (string/undefined) or (message, stack). Other args are kept as `params`; objects
   * (message or params) pass serializeError's allowlist, never raw. */
  private write(level: Level, message: unknown, rest: unknown[]) {
    const args = [message, ...rest];
    const fields: Record<string, unknown> = {};
    const pair = level === 'error' && args.length === 2 && STACK.test(String(args[1]));
    if (args.length > 1 && typeof args.at(-1) === 'string' && !pair) fields.context = args.pop();
    if (level === 'error' && args.length > 1 && typeof (args.at(-1) ?? '') === 'string') {
      fields.stack = args.pop();
    }
    const object = (v: unknown) => Object(v) === v;
    const params = args.slice(1).filter((p) => p !== undefined);
    if (params.length > 0) fields.params = params.map((p) => (object(p) ? serializeError(p) : p));
    if (object(message)) fields.err = message; // through the `err` serializer
    const quiet = level === 'info' ? NEST_BOOTSTRAP : /^ExceptionHandler$/;
    if (quiet.test(String(fields.context))) level = 'debug';
    const msg = object(message) ? (str(serializeError(message).message) ?? '') : String(message);
    (requestScope.getStore() ?? this.logger)[level](fields, msg);
  }
}
