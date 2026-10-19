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
const EVENTS = new Set<unknown>(['request.aborted']);

export const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A route pattern (`/customers/:id`); a run of 5+ digits is never a pattern. */
const ROUTE = /^(?:\/[A-Za-z0-9._~:*-]{0,80}){1,16}$/;
const METHOD = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;
/** A stable code (`TX_ABORTED`, `ECONNRESET`) or a SQLSTATE (`23505`); never a phone number. */
const CODE = /^(?:[A-Z][A-Z0-9_]{1,59}|[0-9A-Z]{5})$/;
const CONTEXT = /^[A-Za-z]{1,40}$/;
const TYPE = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,59}$/;
/** A stack frame's function and location (path:line:col); the rest of the line is dropped. */
const FRAME =
  /^\s*at (?:((?:async |new )?[\w$.<>[\] ]{1,120}) \()?((?:node:|file:\/\/|\/)[\w./@+~-]{1,300})(:\d{1,7}:\d{1,7})\)?/;
/** Never in code names and paths, often in data (phones, ids): such a route or frame is dropped. */
const DIGITS = /\d{5}/;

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

/** Only frame locations of a stack: its header (the message, even multi-line) and anything else
 * on a line are dropped. */
function framesOf(stack: unknown, message: unknown): string | undefined {
  if (typeof stack !== 'string') return undefined;
  const header = typeof message === 'string' && message !== '' ? stack.indexOf(message) : -1;
  const frames = stack
    .slice(header < 0 ? 0 : header + (message as string).length)
    .slice(-20_000) // frames are at the end; a huge message is never scanned
    .split('\n')
    .map((line) => (line.length <= 500 ? FRAME.exec(line) : null))
    .filter((m): m is RegExpExecArray => m !== null && !DIGITS.test(`${m[1] ?? ''}${m[2]}`))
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
    causes.push({ errorType: typeOf(c), code: match(CODE)(read(c, 'code')) });
  }
  return {
    errorType: typeOf(value),
    code: match(CODE)(read(value, 'code')),
    stack: framesOf(read(value, 'stack'), read(value, 'message')),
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
  code?: string;
  context?: string;
  event?: 'request.aborted';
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
  route: (v) => (typeof v === 'string' && !DIGITS.test(v) ? match(ROUTE)(v) : undefined),
  method: match(METHOD),
  statusCode: (v) => (int(599)(v) !== undefined && (v as number) >= 100 ? v : undefined),
  durationMs: (v) => (typeof v === 'number' && v >= 0 && v < 1e9 ? Math.round(v) : undefined),
  code: match(CODE),
  context: match(CONTEXT),
  event: (v) => (EVENTS.has(v) ? v : undefined),
  port: int(65_535),
  count: int(Number.MAX_SAFE_INTEGER),
  variables: (v) => {
    if (!Array.isArray(v)) return undefined;
    const names = v.slice(0, 20).filter((n) => match(ENV_NAME)(n) !== undefined);
    return names.length > 0 ? names : undefined;
  },
  err: (v) => (v === undefined ? undefined : errorFields(v)),
};
const ALLOWED = Object.keys(RULES) as (keyof LogFields)[];

/** The declared, valid fields of `fields`; any other own key (or invalid value) is only counted in
 * `droppedFields`. A declared key set to undefined is absent, not dropped. */
export function buildFields(fields: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (fields === undefined || fields === null) return out;
  let keys: string[] = ['?']; // a primitive or an unreadable object is one dropped field
  try {
    if (Object(fields) === fields) keys = Object.keys(fields);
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
type Write = (msg: LogMessage, fields?: LogFields) => void;

/** The only logger of the API: (message constant, declared fields), in either order. */
export class AppLogger {
  constructor(
    readonly pino: Pino,
    private readonly bound: Record<string, unknown> = {},
  ) {}

  /** A logger whose lines all carry these (validated) fields, e.g. the request's requestId. */
  child(fields: Pick<LogFields, 'requestId' | 'tenantId' | 'userId'>): AppLogger {
    const valid = buildFields(fields);
    delete valid.droppedFields;
    return new AppLogger(this.pino, { ...this.bound, ...valid });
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
      if (!this.pino.isLevelEnabled(level)) return;
      const [msg, fields] = typeof a === 'string' || a === undefined ? [a, b] : [b, a];
      const entry = { ...this.bound, ...buildFields(fields) };
      this.pino[level](entry, MESSAGES.has(msg) ? (msg as string) : LOG.unlisted);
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
    (logger.pino as unknown as Flushable)[pino.symbols.streamSym]?.flushSync?.();
  } catch {
    // The process is ending and stdout is gone or full.
  }
}
