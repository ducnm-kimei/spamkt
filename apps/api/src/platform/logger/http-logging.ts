// Structured JSON logging (pino) and request correlation for the API (definition-of-done §2,
// CLAUDE.md invariant 7).
// - createLogger(): JSON lines with `service: "api"` and ISO time. Every logged object passes
//   redact(): sensitive keys (credentials, Zalo session, phone, message content, skin/health data)
//   are replaced at any depth of any object; errors keep type, scrubbed message/stack, code, cause
//   and AggregateError members only. The DB password is a function, which JSON never serializes.
// - requestLogging(): request id (a sane incoming X-Request-Id or a UUID), echoed in the response
//   and bound as `requestId` to every log line of the request. The access line holds method, route
//   pattern, status and duration only: never raw paths, query values, headers or bodies.
// - NestPinoLogger: Nest's LoggerService on the same logger; Nest's bootstrap chatter is debug.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import type { LoggerService } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { type DestinationStream, type Logger, pino } from 'pino';
import { pinoHttp } from 'pino-http';
import type { LogLevel } from '../config/config.module.js';

export type { DestinationStream, Logger } from 'pino';

export const REQUEST_ID_HEADER = 'X-Request-Id';
/** Accepted incoming ids: one value, 1–128 visible characters from a safe set (no spaces/commas). */
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** Matched against the key lowercased without `-`/`_` (setCookie, set-cookie, SET_COOKIE). */
const SENSITIVE_KEY = new RegExp(
  '^(.*(password|passwd|secret|token|phone|cookie|credential|apikey).*|pass|authori[sz]ation|' +
    'session(id|key)?|imei|zpw.*|sdt|msisdn|content|text|body|messages?|skin.*|allerg(y|ies)|' +
    'contraindications?|doctornotes?|health.*)$',
);
const TOKEN_LIKE = /\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{24,}\b/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE_LIKE = /(?<![\w-])\+?\d(?:[ .-]?\d){8,14}(?!\w)/g;
export const REDACTED = '[Redacted]';
const MAX_DEPTH = 6;

/** Masks phone-like digit runs (keeping the last 3 digits) and token-like strings in free text. */
export const scrub = (text: string): string =>
  text
    .replace(TOKEN_LIKE, (m) => (UUID.test(m) ? m : REDACTED))
    .replace(PHONE_LIKE, (m) => `xxx${m.replace(/\D/g, '').slice(-3)}`);

const isSensitive = (key: string) => SENSITIVE_KEY.test(key.toLowerCase().replace(/[-_]/g, ''));

/** A log-safe copy of `value`. */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth > MAX_DEPTH) return '[Truncated]';
  if (value instanceof Error) {
    const { code, cause } = value as { code?: unknown; cause?: unknown };
    return {
      type: value.name,
      message: scrub(value.message),
      stack: value.stack === undefined ? undefined : scrub(value.stack),
      code: typeof code === 'string' ? code : undefined,
      cause: redact(cause, depth + 1),
      errors: value instanceof AggregateError ? redact(value.errors, depth + 1) : undefined,
    };
  }
  if (value instanceof Date) return value;
  if (value instanceof IncomingMessage || value instanceof ServerResponse) return '[http]';
  if (value instanceof Map || value instanceof Set)
    return `[${value.constructor.name} ${value.size}]`;
  if (ArrayBuffer.isView(value)) return `[binary ${value.byteLength}]`;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSensitive(key) ? REDACTED : redact(item, depth + 1);
  }
  return out;
}

/** stdout, buffered; main() flushes it synchronously before a failed startup exits. */
export const stdoutDestination = () => pino.destination({ dest: 1, sync: false });

export function createLogger(
  level: LogLevel,
  destination: DestinationStream = stdoutDestination(),
): Logger {
  const safe = (object: object) => redact(object) as Record<string, unknown>;
  return pino(
    {
      level,
      base: { service: 'api' },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }), log: safe, bindings: safe },
      serializers: { err: (err: unknown) => err }, // already made safe by redact()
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
};

/**
 * The matched route pattern (`/customers/:id`), else the path without query whose segments with a
 * digit or of 20+ characters become `:param`, so ids, phones and booking tokens never appear.
 */
export function routeOf(req: object): string {
  const { route, baseUrl = '', originalUrl, url = '' } = req as LoggedRequest;
  if (typeof route?.path === 'string') return `${baseUrl}${route.path}`;
  const path = (originalUrl ?? url).split('?')[0] ?? '';
  return path.replace(/[^/]+/g, (s) => (/\d/.test(s) || s.length >= 20 ? ':param' : s));
}

/** The request id of `req`, set by requestLogging() (empty if the middleware did not run). */
export const requestIdOf = (req: object): string => {
  const id = (req as LoggedRequest).id;
  return typeof id === 'string' ? id : '';
};

/** The logger of the current request (bound to its requestId), if any. */
const requestScope = new AsyncLocalStorage<Logger>();

/** Express middleware, installed before every route: correlation id + one access line. */
export function requestLogging(logger: Logger): RequestHandler[] {
  const access = (req: LoggedRequest, res: ServerResponse, val: { durationMs?: unknown }) => ({
    req: { method: req.method, route: routeOf(req) },
    res: { statusCode: res.statusCode },
    durationMs: val.durationMs,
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
    customLogLevel: (req, { statusCode: status }, err) => {
      if (err !== undefined || status >= 500) return 'error';
      if (status >= 400) return 'warn';
      // Liveness probes (every few seconds) are logged only when they fail.
      return routeOf(req) === '/healthz' ? 'silent' : 'info';
    },
  });
  const scope = (req: Request, _res: Response, next: NextFunction) => {
    requestScope.run((req as LoggedRequest).log ?? logger, next);
  };
  return [http as unknown as RequestHandler, scope];
}

type Level = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
const STACK = /\n\s+at /;
/** Nest's per-module/per-route bootstrap lines: debug, so LOG_LEVEL=info shows only what matters. */
const NEST_BOOTSTRAP = new Set([
  'InstanceLoader',
  'RoutesResolver',
  'RouterExplorer',
  'NestFactory',
]);

/** Nest LoggerService writing through pino, with the current request's requestId when there is one. */
export class NestPinoLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log = (message: unknown, ...params: unknown[]) => this.write('info', message, params);
  error = (message: unknown, ...params: unknown[]) => this.write('error', message, params);
  warn = (message: unknown, ...params: unknown[]) => this.write('warn', message, params);
  debug = (message: unknown, ...params: unknown[]) => this.write('debug', message, params);
  verbose = (message: unknown, ...params: unknown[]) => this.write('trace', message, params);
  fatal = (message: unknown, ...params: unknown[]) => this.write('fatal', message, params);

  /** Nest calls (message, ...optional, context?) and error(message, stack?, context?). */
  private write(level: Level, message: unknown, params: unknown[]) {
    const fields: Record<string, unknown> = {};
    const last = params.at(-1);
    if (typeof last === 'string' && !STACK.test(last)) {
      fields.context = last;
      params = params.slice(0, -1);
      if (level === 'info' && NEST_BOOTSTRAP.has(last)) level = 'debug';
    }
    if (typeof params[0] === 'string' && STACK.test(params[0])) fields.stack = scrub(params[0]);
    let msg: string | undefined;
    if (typeof message === 'object' && message !== null) {
      fields[message instanceof Error ? 'err' : 'data'] = message;
    } else {
      msg = scrub(String(message));
    }
    (requestScope.getStore() ?? this.logger)[level](fields, msg);
  }
}
