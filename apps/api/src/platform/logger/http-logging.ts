// Structured JSON logging (pino) and request correlation for the API (definition-of-done §2).
//
// - createLogger(): one JSON line per entry, `service: "api"`, ISO time, no pid/hostname. Keys that
//   look sensitive (password, secret, token, authorization, cookie, phone, api key) are replaced at
//   any depth of plain objects, so a mistaken `log.info({ user })` cannot leak them. The DB password
//   is a function in ApiConfig, which JSON never serializes.
// - requestLogging(): request id (a sane incoming X-Request-Id or a fresh UUID), echoed in the
//   response, bound as `requestId` to every log line of the request (pino-http access line, Nest
//   logs and the problem filter). Only method, path (no query string) and status are logged:
//   never headers, query values or bodies.
// - NestPinoLogger: Nest's LoggerService on top of the same logger.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { LoggerService } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { type DestinationStream, type Logger, pino } from 'pino';
import { pinoHttp } from 'pino-http';
import type { LogLevel } from '../config/config.module.js';

export type { DestinationStream, Logger } from 'pino';

export const REQUEST_ID_HEADER = 'X-Request-Id';
/** Accepted incoming ids: one value, 1–128 visible characters from a safe set (no spaces/commas). */
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SENSITIVE_KEY = /pass(word|wd)?|secret|token|authori[sz]ation|cookie|phone|api[-_]?key/i;
export const REDACTED = '[Redacted]';
const MAX_DEPTH = 8;

/** Copies plain objects and arrays, replacing sensitive keys; other values pass through. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return value; // Error, IncomingMessage, …
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY.test(key) ? REDACTED : redact(item, depth + 1);
  }
  return out;
}

/**
 * Errors keep only type, message, stack and a string code: driver errors carry extra fields (pg's
 * `detail`, `parameters`, …) that can hold row values such as phone numbers.
 */
function serializeError(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const { code } = err as { code?: unknown };
  return {
    type: err.name,
    message: err.message,
    stack: err.stack,
    ...(typeof code === 'string' && { code }),
  };
}

/** stdout, written synchronously so the last line before process.exit() is never lost. */
export const stdoutDestination = (): DestinationStream => pino.destination({ dest: 1, sync: true });

export function createLogger(
  level: LogLevel,
  destination: DestinationStream = stdoutDestination(),
): Logger {
  return pino(
    {
      level,
      base: { service: 'api' },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        level: (label) => ({ level: label }),
        log: (object) => redact(object) as Record<string, unknown>,
        bindings: (bindings) => redact(bindings) as Record<string, unknown>,
      },
      serializers: { err: serializeError },
    },
    destination,
  );
}

type LoggedRequest = IncomingMessage & { id?: unknown; log?: Logger; originalUrl?: string };

const pathOf = (req: { originalUrl?: string; url?: string }) =>
  (req.originalUrl ?? req.url ?? '').split('?')[0];

/** The request id of `req`, set by requestLogging() (empty if the middleware did not run). */
export const requestIdOf = (req: object): string => {
  const id = (req as LoggedRequest).id;
  return typeof id === 'string' ? id : '';
};

/** The logger of the current request (bound to its requestId), if any. */
const requestScope = new AsyncLocalStorage<Logger>();

/** Express middleware, installed before every route: correlation id + one access line. */
export function requestLogging(logger: Logger): RequestHandler[] {
  const http = pinoHttp<LoggedRequest, ServerResponse>({
    logger,
    quietReqLogger: true, // req.log = logger.child({ requestId }) only
    customAttributeKeys: { reqId: 'requestId', responseTime: 'durationMs' },
    genReqId: (req, res) => {
      const incoming = req.headers['x-request-id'];
      const id =
        typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
      res.setHeader(REQUEST_ID_HEADER, id);
      return id;
    },
    wrapSerializers: false,
    serializers: {
      req: (req: LoggedRequest) => ({ method: req.method, path: pathOf(req) }),
      res: (res: ServerResponse) => ({ statusCode: res.statusCode }),
    },
    customLogLevel: (_req, res, err) =>
      err !== undefined || res.statusCode >= 500
        ? 'error'
        : res.statusCode >= 400
          ? 'warn'
          : 'info',
    // Liveness probes (every few seconds) are logged only when they fail.
    autoLogging: { ignore: (req) => pathOf(req) === '/healthz' },
  });
  const scope = (req: Request, _res: Response, next: NextFunction) => {
    const log = (req as LoggedRequest).log ?? logger;
    requestScope.run(log, next);
  };
  return [http as unknown as RequestHandler, scope];
}

type Level = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
const STACK = /\n\s+at /;

/** Nest LoggerService writing through pino, with the current request's requestId when there is one. */
export class NestPinoLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, ...params: unknown[]) {
    this.write('info', message, params);
  }
  error(message: unknown, ...params: unknown[]) {
    this.write('error', message, params);
  }
  warn(message: unknown, ...params: unknown[]) {
    this.write('warn', message, params);
  }
  debug(message: unknown, ...params: unknown[]) {
    this.write('debug', message, params);
  }
  verbose(message: unknown, ...params: unknown[]) {
    this.write('trace', message, params);
  }
  fatal(message: unknown, ...params: unknown[]) {
    this.write('fatal', message, params);
  }

  /** Nest calls (message, ...optional, context?) and error(message, stack?, context?). */
  private write(level: Level, message: unknown, params: unknown[]) {
    const fields: Record<string, unknown> = {};
    const last = params.at(-1);
    if (typeof last === 'string' && !STACK.test(last)) {
      fields.context = last;
      params = params.slice(0, -1);
    }
    if (typeof params[0] === 'string' && STACK.test(params[0])) fields.stack = params[0];
    let msg: string | undefined;
    if (message instanceof Error) {
      fields.err = message;
    } else if (typeof message === 'object' && message !== null) {
      fields.data = message;
    } else {
      msg = String(message);
    }
    (requestScope.getStore() ?? this.logger)[level](fields, msg);
  }
}
