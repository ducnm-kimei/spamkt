// Structured JSON logging (pino) and request correlation (definition-of-done §2, invariant 7).
// Every logged object passes redact() and every string scrub(); the access line holds method, route pattern, status and
// duration only (never raw paths, query values, headers or bodies); every line of a request has
// its `requestId`. The DB password is a function in ApiConfig, which JSON never serializes.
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
/**
 * Matched against the key lowercased without `-`/`_` (setCookie, set-cookie, SET_COOKIE): secrets,
 * Zalo session, contact data, message content, skin/health data. Boolean values are kept.
 */
const SENSITIVE_KEY = new RegExp(
  '^(.*(password|passwd|secret|token|phone|cookie|credential|apikey|email).*|pass|pin|otp|' +
    'authori[sz]ation|session.*|imei.*|zpw.*|sdt|msisdn|mobile|tel|content|text|body|messages?|' +
    'notes?|doctornotes?|skin.*|allerg(y|ies)|contraindications?|health(?!y).*|' +
    '(before|after)?photos?|images?)$',
);
const TOKEN_LIKE = /\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{24,}\b/g;
const HEX_ID = /^[0-9a-f]+(-[0-9a-f]+)+$/i; // UUIDs and similar ids are not secrets
/** Vietnamese numbers: 0 or (+)84, then 9–10 digits, optionally grouped by space, dot or dash. */
const PHONE_LIKE = /(?<![\w.+-])(?:\+?84|0)[ .-]?\d(?:[ .-]?\d){8,9}(?![\w-])/g;
export const REDACTED = '[Redacted]';
const MAX_DEPTH = 6;

/** Masks phone-like digit runs (keeping the last 3 digits) and token-like strings in free text. */
export const scrub = (text: string): string =>
  text
    .replace(TOKEN_LIKE, (m) => (HEX_ID.test(m) ? m : REDACTED))
    .replace(PHONE_LIKE, (m) => `xxx${m.replace(/\D/g, '').slice(-3)}`);

const isSensitive = (key: string) => SENSITIVE_KEY.test(key.toLowerCase().replace(/[-_]/g, ''));

/** A log-safe copy of `value`. */
export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrub(value);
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
    const hide = isSensitive(key) && typeof item !== 'boolean';
    out[key] = hide ? REDACTED : redact(item, depth + 1);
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
      hooks: {
        logMethod(args, method) {
          const safeArgs = args.map((a: unknown) => (typeof a === 'string' ? scrub(a) : a));
          method.apply(this, safeArgs as Parameters<typeof method>);
        },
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
};

/** The route pattern, else the path with segments holding a digit or 20+ chars as `:param`. */
export function routeOf(req: object): string {
  const { route, baseUrl = '', originalUrl, url = '' } = req as LoggedRequest;
  if (typeof route?.path === 'string') return `${baseUrl}${route.path}`;
  const path = (originalUrl ?? url).split('?')[0] ?? '';
  return path.replace(/[^/]+/g, (s) => (/\d/.test(s) || s.length >= 20 ? ':param' : s));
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
    if (typeof params[0] === 'string' && STACK.test(params[0])) fields.stack = params[0];
    let msg: string | undefined;
    if (typeof message === 'object' && message !== null) {
      fields[message instanceof Error ? 'err' : 'data'] = message;
    } else {
      msg = String(message); // scrubbed by the logger's logMethod hook
    }
    (requestScope.getStore() ?? this.logger)[level](fields, msg);
  }
}
