// Allowlist logging (definition-of-done §2, invariant 7): a log line holds only DECLARED fields, each
// validated, and a message from LOG (never free text). Any other field is dropped, not redacted, and
// only counted (`droppedFields`). Only declared keys are ever read: no deep walk, so cyclic objects,
// BigInt or hostile Proxies cannot block or throw. Errors keep their type, stable code and stack
// frames (locations), never a message. Debug a failure by its requestId. pino is only the transport.
// Framework-free: the API (Nest/Express wiring) and the Zalo gateway build on it.
import { type DestinationStream, type Logger as Pino, pino } from 'pino';

export type { DestinationStream } from 'pino';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Every message a log line can carry. */
export const LOG = {
  listening: 'listening',
  startupFailed: 'startup failed',
  requestCompleted: 'request completed',
  requestFailed: 'request failed',
  dbIdleError: 'idle database client error',
  nestLog: 'nest.log', // any other Nest/app Logger text: only its context is kept
  nestBootstrap: 'nest.bootstrap',
  nestStarted: 'nest.started',
  nestException: 'nest.exception',
  unlisted: 'log.unlisted', // a message that is not one of these
} as const;
export type LogMessage = (typeof LOG)[keyof typeof LOG];
const MESSAGES = new Set<unknown>(Object.values(LOG));
/** Every `event` a log line can carry: the Set and the type both come from this list. */
export const LOG_EVENTS = ['request.aborted', 'request.failed'] as const;
export type LogEvent = (typeof LOG_EVENTS)[number];
const EVENTS = new Set<unknown>(LOG_EVENTS);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A request id is a UUID (any version): a client `X-Request-Id` that is not one (a phone, free
 * text) is rejected and the caller generates a new id. */
export const REQUEST_ID = UUID;
export const isValidRequestId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
/** Logged instead of a route when the router matched none (never `req.path`). */
export const UNMATCHED_ROUTE = '<unmatched>';
/** An Express 5 (path-to-regexp 8) router pattern, never a concrete path: `/`, static words
 * (letters, digits, `-`, `_`), `:param` and `*name` placeholders, `{...}` optional groups, e.g.
 * `/customers/:id`, `/s/*path`, `/{*splat}`, `/c{/:id}`. Parameter names have no digits. */
const ROUTE_CHARS = /^\/[A-Za-z0-9_/:*{}-]{0,199}$/;
const ROUTE_PARAM = /[:*][A-Za-z_]{1,40}/g;
/** A static segment may hold a short digit part (`v1`, `s3`, `42`), never a phone: no run of 3+
 * digits, no `\d[._-]\d` group, at most 4 digits in the whole route (`/09/01/23/45/67`). */
function isRoute(v: unknown): boolean {
  if (typeof v !== 'string' || !ROUTE_CHARS.test(v)) return false;
  let depth = 0;
  for (const ch of v) {
    if (ch === '{') depth++;
    else if (ch === '}' && --depth < 0) return false;
  }
  if (depth !== 0) return false;
  // Removed, not replaced: digits on both sides of a placeholder join into one run.
  const statics = v.replace(ROUTE_PARAM, '').replace(/[{}]/g, '');
  if (/[:*]/.test(statics)) return false; // a bare `:` or `*` (Express 4 syntax)
  const segments = statics.split('/');
  return (
    segments.length <= 17 &&
    statics.replace(/\D/g, '').length <= 4 &&
    segments.every((s) => !/\d{3}/.test(s) && !DIGIT_GROUPS.test(s))
  );
}
const METHOD = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;
/** A stable code (`TX_ABORTED`, `ECONNRESET`) without a run of 5+ digits or a `\d[._-]\d` group
 * (`TEL_090_123_4567`), or a SQLSTATE (`23505`).
 * A name like `NGUYEN_VAN_A` looks like a code: codes must be constants, never built from data. */
const CODE = /^[A-Z][A-Z0-9_]{1,39}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
const CONTEXT = /^[A-Za-z]{1,40}$/;
const TYPE = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,59}$/;
/** A stack frame's function and location (path:line:col); the rest of the line is dropped. No `@`
 * and no spaces in the path; the only spaces allowed are `async `/`new ` and ` [as name]`. */
const FRAME =
  /^\s*at (?:((?:async |new )?[\w$.<>]{1,120}(?: \[as [\w$.<>]{1,60}\])?) \()?((?:node:|file:\/\/|\/)[\w./+~-]{1,300})(:\d{1,7}:\d{1,7})\)?/;
/** Never in code names and paths, often in data (phones, ids): such a code or frame is dropped. */
const DIGITS = /\d{5}/;
/** A formatted digit run (`090.123.4567`, `0901-234-567`, `090_123`): data, not a frame. */
const DIGIT_GROUPS = /\d[._-]\d/;

/** Reads one property; a throwing getter or a revoked Proxy reads as undefined. */
function read(value: unknown, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}
const match = (re: RegExp) => (v: unknown) => (typeof v === 'string' && re.test(v) ? v : undefined);
const int = (max: number) => (v: unknown) =>
  Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= max ? v : undefined;
/** A string code, or a numeric one (zca-js `ZaloApiError`, HTTP clients) in -99999..99999. */
const code = (v: unknown) => {
  if (typeof v === 'number')
    return Number.isSafeInteger(v) && Math.abs(v) <= 99_999 ? v : undefined;
  if (typeof v !== 'string') return undefined;
  if (SQLSTATE.test(v)) return v;
  return CODE.test(v) && !DIGITS.test(v) && !DIGIT_GROUPS.test(v) ? v : undefined;
};

/** Only frame locations of a stack: any line that is not a strict frame (the header, a message even
 * if mutated after capture) and anything after the location on a line are dropped. */
function framesOf(stack: unknown): string | undefined {
  if (typeof stack !== 'string') return undefined;
  const frames = stack
    .slice(-20_000) // frames are at the end; a huge message is never scanned
    .split('\n')
    .map((line) => (line.length <= 500 ? FRAME.exec(line) : null))
    .filter((m): m is RegExpExecArray => {
      const name = m && `${m[1] ?? ''} ${m[2]}`; // the frame without its trailing :line:col
      return name !== null && !DIGITS.test(name) && !DIGIT_GROUPS.test(name);
    })
    .slice(0, 30)
    .map(([, fn, path, at]) => (fn ? `at ${fn} (${path}${at})` : `at ${path}${at}`));
  return frames.length > 0 ? frames.join('\n') : undefined;
}

function typeOf(value: unknown): string {
  if (Object(value) !== value) return typeof value;
  try {
    const name = (Object.getPrototypeOf(value) as { constructor?: { name?: unknown } } | null)
      ?.constructor?.name;
    return match(TYPE)(name) ?? 'Object';
  } catch {
    return 'Unknown';
  }
}

/** An error as `errorType` + stable `code` + stack frames; causes as types and codes (≤ 4). */
export function errorFields(value: unknown): Record<string, unknown> {
  const causes: { errorType: string; code?: unknown }[] = [];
  for (let c = read(value, 'cause'); c !== undefined && causes.length < 4; c = read(c, 'cause')) {
    causes.push({ errorType: typeOf(c), code: code(read(c, 'code')) });
  }
  return {
    errorType: typeOf(value),
    code: code(read(value, 'code')),
    stack: framesOf(read(value, 'stack')),
    causes: causes.length > 0 ? causes : undefined,
  };
}

export interface LogFields {
  requestId?: string;
  tenantId?: string;
  userId?: string;
  route?: string;
  method?: string;
  statusCode?: number;
  durationMs?: number;
  code?: string | number;
  context?: string;
  event?: LogEvent;
  port?: number;
  count?: number;
  /** Names of environment variables (a configuration error), never their values. */
  variables?: readonly string[];
  /** Any thrown value: logged as errorFields(). */
  err?: unknown;
}

const RULES: Record<keyof LogFields, (v: unknown) => unknown> = {
  requestId: match(REQUEST_ID),
  tenantId: match(UUID),
  userId: match(UUID),
  route: (v) => (v === UNMATCHED_ROUTE || isRoute(v) ? v : undefined),
  method: match(METHOD),
  statusCode: (v) => (int(599)(v) !== undefined && (v as number) >= 100 ? v : undefined),
  // Bounded so that an id or phone stored as a number (84901234567) is dropped.
  durationMs: (v) =>
    typeof v === 'number' && v >= 0 && v <= 86_400_000 ? Math.round(v) : undefined,
  code,
  context: match(CONTEXT),
  event: (v) => (EVENTS.has(v) ? v : undefined),
  port: int(65_535),
  count: int(1_000_000),
  variables: (v) => {
    if (!Array.isArray(v)) return undefined;
    const names = v.slice(0, 20).filter((n) => match(ENV_NAME)(n) !== undefined);
    return names.length > 0 ? names : undefined;
  },
  err: (v) => (v === undefined ? undefined : errorFields(v)),
};
const ALLOWED = Object.keys(RULES) as (keyof LogFields)[];

/** An Error (or anything with a string stack) passed where fields are expected. */
function isErrorLike(value: unknown): boolean {
  try {
    return value instanceof Error || typeof read(value, 'stack') === 'string';
  } catch {
    return false; // revoked Proxy
  }
}

/** The declared, valid fields of `fields`; any other own key (or invalid value) is only counted in
 * `droppedFields`. A declared key set to undefined is absent, not dropped. An Error given as the
 * fields is logged as `{ err }`, so its type and frames are kept. */
export function buildFields(fields: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (fields === undefined || fields === null) return out;
  if (Object(fields) === fields && isErrorLike(fields)) fields = { err: fields };
  let keys: string[] = ['?']; // a primitive or an unreadable object is one dropped field
  try {
    if (Object(fields) === fields) keys = Object.keys(fields as object);
  } catch {
    // revoked Proxy: nothing can be listed
  }
  let dropped = keys.length;
  for (const key of ALLOWED) {
    const raw = read(fields, key);
    let value: unknown;
    try {
      value = raw === undefined ? undefined : RULES[key](raw);
    } catch {
      // a hostile array (variables): dropped
    }
    if (value !== undefined) out[key] = value;
    if ((value !== undefined || raw === undefined) && keys.includes(key)) dropped--;
  }
  if (dropped > 0) out.droppedFields = dropped;
  return out;
}

export type Level = Exclude<LogLevel, 'silent'>;
type Write = (msg: LogMessage, fields?: LogFields | Error) => void;

/** The pino behind each AppLogger: module-private, so no caller can write around the allowlist. */
const PINOS = new WeakMap<AppLogger, Pino>();

/** The only logger of the API: (message constant, declared fields), in either order. */
export class AppLogger {
  constructor(
    pino: Pino,
    private readonly bound: Record<string, unknown> = {},
  ) {
    PINOS.set(this, pino);
  }

  /** A logger whose lines all carry these (validated) fields, e.g. the request's requestId. */
  child(fields: Pick<LogFields, 'requestId' | 'tenantId' | 'userId'>): AppLogger {
    const valid = buildFields(fields);
    delete valid.droppedFields;
    return new AppLogger(PINOS.get(this) as Pino, { ...this.bound, ...valid });
  }

  fatal: Write = (a, b) => this.write('fatal', a, b);
  error: Write = (a, b) => this.write('error', a, b);
  warn: Write = (a, b) => this.write('warn', a, b);
  info: Write = (a, b) => this.write('info', a, b);
  debug: Write = (a, b) => this.write('debug', a, b);
  trace: Write = (a, b) => this.write('trace', a, b);

  /** Never throws: logging must not turn into a second failure. */
  write(level: Level, a: unknown, b?: unknown): void {
    try {
      const pino = PINOS.get(this);
      if (!pino?.isLevelEnabled(level)) return;
      const [msg, fields] = typeof a === 'string' || a === undefined ? [a, b] : [b, a];
      const entry = { ...this.bound, ...buildFields(fields) };
      pino[level](entry, MESSAGES.has(msg) ? (msg as string) : LOG.unlisted);
    } catch {
      // A broken destination: nothing better to do.
    }
  }
}

/** stdout, buffered: flushed by pino on exit, by flushLogs() on a signal. */
export const stdoutDestination = () => pino.destination({ dest: 1, sync: false });

const SERVICE = /^[a-z][a-z0-9-]{0,39}$/;

/** A logger of `service` (a fixed name such as `api` or `zalo-gateway`). */
export function createLogger(
  level: LogLevel,
  destination: DestinationStream = stdoutDestination(),
  service = 'api',
): AppLogger {
  if (!SERVICE.test(service)) throw new Error('invalid service name');
  const options = {
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label: string) => ({ level: label }) },
    serializers: { err: (e: unknown) => e }, // already built by errorFields
  };
  return new AppLogger(pino(options, destination));
}

type Flushable = Record<symbol, { flushSync?: () => void } | undefined>;
/** Synchronously writes out what `logger` still buffers; never throws (EAGAIN, destroyed stream). */
export function flushLogs(logger: AppLogger): void {
  try {
    (PINOS.get(logger) as unknown as Flushable | undefined)?.[
      pino.symbols.streamSym
    ]?.flushSync?.();
  } catch {
    // The process is ending and stdout is gone or full.
  }
}
