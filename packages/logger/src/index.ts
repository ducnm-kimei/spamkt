// Allowlist logging (definition-of-done §2, invariant 7): a log line holds only DECLARED fields, each
// validated, and a message from LOG (never free text). Any other field is dropped, not redacted, and
// only counted (`droppedFields`). Only declared keys are ever read: no deep walk, so cyclic objects,
// BigInt or hostile Proxies cannot block or throw. Errors keep only their type and stable code (and
// those of their causes): never a message, a stack or a frame, since a stack carries the message and
// any line written into it. Debug a failure by its requestId and code. pino is only the transport.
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
  /** withTenant found a session-level tenant context and destroyed that connection (`code` only). */
  dbTenantContextLeaked: 'tenant context leaked; connection discarded',
  /** Tenant resolution degraded (e.g. HOST_LOOKUP_BUSY, _STALE, _FAILED): rate-limited, with
   * `code` and `count` only. */
  tenantLookupDegraded: 'tenant lookup degraded',
  /** AuthGuard could not reach the database for the session check (503s): rate-limited, with
   * `code` and `count` only. */
  authSessionCheckDegraded: 'session check degraded',
  /** The Super Admin login hit a configuration or best-effort failure (S1-15m): fixed `code` only
   * (PLATFORM_TOTP_KEY_UNAVAILABLE, AUTH_FORGIVE_FAILED); never a secret or an identifier. */
  platformAuthDegraded: 'platform auth degraded',
  /** The permission cache skipped entries (S1-08f) or failed to delete them after an RBAC change
   * (S1-08g): fixed `code` and `count` only (PERMISSION_CACHE_ENTRY_TOO_LARGE, rate-limited;
   * PERMISSION_CACHE_INVALIDATION_FAILED, one per change); never a tenant, user or permission. */
  permissionCacheDegraded: 'permission cache degraded',
  /** PermissionGuard could not reach the database to load permissions (503s, S1-08h):
   * rate-limited, with `code` and `count` only. */
  permissionCheckDegraded: 'permission check degraded',
  /** Object storage failed (S1-12e, 503 STORAGE_UNAVAILABLE): error type and HTTP `statusCode`
   * only; never a message, URL, key or bucket. */
  storageDegraded: 'storage degraded',
  /** Socket.IO degraded (S2-15): fixed `code` + `count`, rate-limited; never token/Host/payload. */
  realtimeDegraded: 'realtime degraded',
  /** One remote customer-code dispatch finished (S24-01b): `tenantId`, `outcome` and `reused`
   * only; never a phone, index, uid, code, code id or error text. */
  portalCodeDispatch: 'portal.code_dispatch',
  nestLog: 'nest.log', // any other Nest/app Logger text: only its context is kept
  nestBootstrap: 'nest.bootstrap',
  nestStarted: 'nest.started',
  nestException: 'nest.exception',
  unlisted: 'log.unlisted', // a message that is not one of these
} as const;
export type LogMessage = (typeof LOG)[keyof typeof LOG];
/** Every `event` a log line can carry: the Set and the type both come from this list. */
export const LOG_EVENTS = ['request.aborted', 'request.failed'] as const;
export type LogEvent = (typeof LOG_EVENTS)[number];
const EVENTS = new Set<unknown>(LOG_EVENTS);
/** Every `outcome` a portal.code_dispatch line can carry. */
export const LOG_DISPATCH_OUTCOMES = [
  ...['sent', 'not_sent', 'unknown', 'skipped'],
  ...['lookup_failed', 'busy', 'error'],
] as const;
export type LogDispatchOutcome = (typeof LOG_DISPATCH_OUTCOMES)[number];
const OUTCOMES = new Set<unknown>(LOG_DISPATCH_OUTCOMES);
/** Every database pool a `pool` field can name (the API's spa_app pool, the outbox relay's). */
const DB_POOLS = new Set<unknown>(['app', 'relay'] satisfies LogFields['pool'][]);
/** Every reason a configuration error may give for one variable (the `reasons` field): fixed text
 * naming variables only, never a value, path or fs error. Add new reasons here. */
export const LOG_CONFIG_REASONS = [
  'production accepts only CRYPTO_MASTER_KEY_FILE',
  'only PUSH_VAPID_PRIVATE_KEY_FILE is accepted',
  'must be mailto:<address> or an https:// URL',
  'must not contain credentials',
  'must name a public host, not localhost, a reserved or local name or an IP address',
  'set PUSH_VAPID_PRIVATE_KEY_HOST_FILE in .env and enable compose.push.yaml',
  'unreadable: missing, not a regular file or too large',
  'unreadable: missing or not a regular file',
  'larger than 1 MiB',
  'not a PEM file of valid certificates',
  'not a 32-byte base64url key',
  'not a P-256 private key',
  'does not match PUSH_VAPID_PUBLIC_KEY',
  'only AUTH_JWT_SECRET_FILE is accepted',
  'not base64 of at least 32 random bytes: generate it with openssl rand -base64 48',
  'must differ from the encryption master keys',
  'must be true or false',
  'must be a whole number from 1 to its documented maximum',
  'must be 0 or 1',
  'must be a whole number from 0 to its documented maximum',
  'false is allowed only with NODE_ENV=development',
  'must not be lower than AUTH_LOCKOUT_BASE_SECONDS',
  'only PLATFORM_JWT_SECRET_FILE is accepted',
  'only PLATFORM_TOTP_KEY_FILE is accepted',
  'must differ from every other authentication and encryption key',
  'not canonical base64 of exactly 32 bytes: generate it with openssl rand -base64 32',
  'a public development key is refused in production',
] as const;
export type LogConfigReason = (typeof LOG_CONFIG_REASONS)[number];
const CONFIG_REASONS = new Set<unknown>(LOG_CONFIG_REASONS);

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
/** A stable code (`TX_ABORTED`, `ECONNRESET`, `HTTP_404`) with at most 4 digits in total and no
 * `\d[._-]\d` group (`TEL_090_123_4567`, `A0901B234C567`), or a SQLSTATE: exactly 5 characters
 * (`23505`, `22P02`).
 * A name like `NGUYEN_VAN_A` looks like a code: codes must be constants, never built from data. */
const CODE = /^[A-Z][A-Z0-9_]{1,39}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
/** A class-like name (`CustomerService`, `S3UploadService`, `Oauth2Controller`): ≤ 40 letters and
 * digits, digits limited as in code(). The API's Nest adapter accepts no context this rejects. */
const CONTEXT = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
export const isLogContext = (v: unknown): v is string =>
  typeof v === 'string' && CONTEXT.test(v) && fewDigits(v);
const TYPE = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,59}$/;
/** At most 4 digits and no `\d[._-]\d` group, as in code(): no phone in a name. */
const fewDigits = (v: string) => v.replace(/\D/g, '').length <= 4 && !DIGIT_GROUPS.test(v);
/** A formatted digit run (`090.123.4567`, `0901-234-567`, `090_123`): data, not a code or a route. */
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
  if (SQLSTATE.test(v)) return v; // exactly 5 characters: no room for a phone
  return CODE.test(v) && fewDigits(v) ? v : undefined;
};

function typeOf(value: unknown): string {
  if (Object(value) !== value) return typeof value;
  try {
    const name = (Object.getPrototypeOf(value) as { constructor?: { name?: unknown } } | null)
      ?.constructor?.name;
    return typeof name === 'string' && TYPE.test(name) && fewDigits(name) ? name : 'Object';
  } catch {
    return 'Unknown';
  }
}

const isObject = (v: unknown): v is object => typeof v === 'object' && v !== null;

/** An error as `errorType` + stable `code`; causes as types and codes (≤ 4). Never a stack. */
export function errorFields(value: unknown): Record<string, unknown> {
  const causes: { errorType: string; code?: unknown }[] = [];
  // Only an object is a cause: `{ cause: null }`, a string or a number ends the chain.
  for (let c = read(value, 'cause'); isObject(c) && causes.length < 4; c = read(c, 'cause')) {
    causes.push({ errorType: typeOf(c), code: code(read(c, 'code')) });
  }
  return {
    errorType: typeOf(value),
    code: code(read(value, 'code')),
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
  /** How a remote code dispatch ended (portal.code_dispatch). */
  outcome?: LogDispatchOutcome;
  /** Whether that dispatch reused a stored uid instead of a new findUser. */
  reused?: boolean;
  /** Which database pool a line is about (the outbox relay's idle-client errors say 'relay'). */
  pool?: 'app' | 'relay';
  port?: number;
  count?: number;
  /** Names of environment variables (a configuration error), never their values. */
  variables?: readonly string[];
  /** Why some of those variables were refused: name -> one of LOG_CONFIG_REASONS (never a value). */
  reasons?: Readonly<Record<string, LogConfigReason>>;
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
  context: (v) => (isLogContext(v) ? v : undefined),
  event: (v) => (EVENTS.has(v) ? v : undefined),
  outcome: (v) => (OUTCOMES.has(v) ? v : undefined),
  reused: (v) => (typeof v === 'boolean' ? v : undefined),
  pool: (v) => (DB_POOLS.has(v) ? v : undefined),
  port: int(65_535),
  count: int(1_000_000),
  variables: (v) => {
    if (!Array.isArray(v)) return undefined;
    const names = v
      .slice(0, 20)
      .filter((n) => typeof n === 'string' && ENV_NAME.test(n) && fewDigits(n));
    return names.length > 0 ? names : undefined;
  },
  reasons: (v) => {
    if (!isPlainObject(v)) return undefined;
    const out: Record<string, unknown> = {};
    for (const name of Object.keys(v).slice(0, 20)) {
      const reason = read(v, name);
      if (ENV_NAME.test(name) && fewDigits(name) && CONFIG_REASONS.has(reason)) out[name] = reason;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  },
  err: (v) => (v === undefined ? undefined : errorFields(v)),
};
type Rules = Readonly<Record<string, (v: unknown) => unknown>>;

/** A service field's validator: a LogFields one by name, `uuid`, an integer range or constants. */
export type FieldSpec =
  | keyof LogFields
  | 'uuid'
  | { readonly int: readonly [min: number, max: number] }
  | {
      readonly oneOf: readonly (string | number | boolean)[];
      readonly fallback?: keyof LogFields;
    };

/** The widest `{ int }` range: 8 digits, so a phone number (9+ digits) never fits. */
const INT_SPEC_LIMIT = 99_999_999;
const badSpec = () => new Error('invalid field spec');

/** Only the rules named here: an unknown name ('constructor', 'toString') or shape throws. */
function ruleOf(spec: FieldSpec): (v: unknown) => unknown {
  if (spec === 'uuid') return match(UUID);
  if (typeof spec === 'string') {
    if (!Object.hasOwn(RULES, spec)) throw badSpec();
    return RULES[spec];
  }
  if (typeof spec !== 'object' || spec === null) throw badSpec();
  if (Object.hasOwn(spec, 'oneOf') && Array.isArray((spec as { oneOf: unknown }).oneOf)) {
    const list = (spec as { oneOf: unknown[] }).oneOf;
    if (!list.every((c) => ['string', 'number', 'boolean'].includes(typeof c))) throw badSpec();
    const allowed = new Set<unknown>(list);
    const fallback = Object.hasOwn(spec, 'fallback')
      ? ruleOf((spec as { fallback: keyof LogFields }).fallback)
      : () => undefined;
    return (v) => (allowed.has(v) ? v : fallback(v));
  }
  const range: unknown = Object.hasOwn(spec, 'int') ? (spec as { int: unknown }).int : undefined;
  const [min, max] = Array.isArray(range) ? (range as unknown[]) : [];
  const bounded = (n: unknown): n is number =>
    Number.isSafeInteger(n) && Math.abs(n as number) <= INT_SPEC_LIMIT;
  if (range === undefined || !bounded(min) || !bounded(max) || min > max) throw badSpec();
  return (v) =>
    Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max ? v : undefined;
}

/** A service's own allowlist: other messages log as LOG.unlisted, other fields are dropped. `scope`
 * names the fields child() may bind (none by default). */
export interface LogSpec<M extends string, F extends object, C = F> {
  readonly service: string;
  readonly messages: readonly M[];
  readonly fields: { readonly [K in keyof F]-?: FieldSpec };
  readonly scope?: readonly (keyof C & keyof F & string)[];
}

/** Keys the logger writes itself (pino's base, level, time, msg; droppedFields): never a field. */
const RESERVED = new Set(['service', 'level', 'time', 'msg', 'droppedFields', 'pid', 'hostname']);
/** Parts of names of credentials and personal identifiers (issue #194): a field whose name contains
 * one, compared without case, `_` or `-` (`customerPhone`, `zalo_cookie`, `tokenHash`), is never a
 * field, whatever its rule. The allowlist already drops them from every line; this keeps a service
 * spec from declaring one (`password: 'code'`, `email: { oneOf: [...] }`). */
const SECRET_NAME_PARTS = [
  ...['password', 'passwd', 'secret', 'token', 'cookie', 'phone', 'email', 'otp', 'jwt'],
  'authorization',
];
const isSecretName = (name: string) => {
  const folded = name.replace(/[_-]/g, '').toLowerCase();
  return SECRET_NAME_PARTS.some((part) => folded.includes(part));
};
/** A spec field name: not reserved, not a SECRET_NAME_PARTS one and not an Object.prototype member
 * ('toString', '__proto__'), which would always look present or set the prototype of a line. */
function checkFieldName(name: string): void {
  if (RESERVED.has(name) || isSecretName(name) || name in Object.prototype)
    throw new Error('invalid field name');
}

/** An Error (or anything with a string stack) passed where fields are expected. */
function isErrorLike(value: unknown): boolean {
  try {
    return value instanceof Error || typeof read(value, 'stack') === 'string';
  } catch {
    return false; // revoked Proxy
  }
}

/** `value[key]` only if it is an own property: an inherited member is never a present field. */
function readOwn(value: object, key: string): unknown {
  try {
    return Object.hasOwn(value, key) ? read(value, key) : undefined;
  } catch {
    return undefined; // revoked Proxy
  }
}

/** A plain object (`{...}` or `Object.create(null)`): never an array, Buffer, typed array or Map. */
function isPlainObject(value: unknown): value is object {
  if (Object(value) !== value || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** The declared, valid fields of `fields`; any other own key (or invalid value) is only counted in
 * `droppedFields`. A declared key set to undefined is absent, not dropped. An Error given as the
 * fields is logged as `{ err }`, so its type and code are kept. Anything but a plain object (a
 * primitive, an array, a Buffer, a Map...) is one dropped field, and its keys are never listed. */
export function buildFields(fields: unknown, rules: Rules = RULES): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (fields === undefined || fields === null) return out;
  if (Object(fields) === fields && isErrorLike(fields)) fields = { err: fields };
  let keys: string[] = ['?']; // a non-plain or an unreadable object is one dropped field
  try {
    if (!isPlainObject(fields)) return { droppedFields: 1 };
    keys = Object.keys(fields);
  } catch {
    // revoked Proxy: nothing can be listed
  }
  let dropped = keys.length;
  for (const [key, rule] of Object.entries(rules)) {
    const raw = readOwn(fields as object, key);
    let value: unknown;
    try {
      value = raw === undefined ? undefined : rule(raw);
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
type ChildFields = Pick<LogFields, 'requestId' | 'tenantId' | 'userId'>;
const API_SCOPE: readonly (keyof ChildFields)[] = ['requestId', 'tenantId', 'userId'];

/** The only logger of the API: (message constant, declared fields), in either order. Made only by
 * createLogger() and child(); the constructor is not exported. */
export interface AppLogger {
  /** A logger whose lines all carry these (validated) fields, e.g. the request's requestId. */
  child(fields: ChildFields): AppLogger;
  readonly fatal: Write;
  readonly error: Write;
  readonly warn: Write;
  readonly info: Write;
  readonly debug: Write;
  readonly trace: Write;
  /** Never throws: logging must not turn into a second failure. */
  write(level: Level, a: unknown, b?: unknown): void;
}

/** The logger of another service (createLogger with a LogSpec): the same API over its own set. */
export type ServiceLogger<M extends string, F extends object, C = F> = {
  readonly [L in Level]: (msg: M, fields?: F | Error) => void;
} & Pick<AppLogger, 'write'> & { child(fields: C): ServiceLogger<M, F, C> };

/** The pino and the validated, frozen bound fields behind each logger: module-private, so no caller
 * can write around the allowlist or change the bound fields. */
interface State {
  readonly pino: Pino;
  readonly bound: Readonly<Record<string, unknown>>;
  readonly messages: ReadonlySet<unknown>;
  readonly rules: Rules;
  /** The rules of the fields child() may bind. */
  readonly scope: Rules;
}
const STATES = new WeakMap<object, State>();

class Logger implements AppLogger {
  constructor(state: State) {
    STATES.set(this, state);
    Object.freeze(this);
  }

  child(fields: ChildFields): AppLogger {
    const state = STATES.get(this) as State;
    const valid = buildFields(fields, state.scope);
    delete valid.droppedFields;
    return new Logger({ ...state, bound: Object.freeze({ ...state.bound, ...valid }) });
  }

  readonly fatal: Write = (a, b) => this.write('fatal', a, b);
  readonly error: Write = (a, b) => this.write('error', a, b);
  readonly warn: Write = (a, b) => this.write('warn', a, b);
  readonly info: Write = (a, b) => this.write('info', a, b);
  readonly debug: Write = (a, b) => this.write('debug', a, b);
  readonly trace: Write = (a, b) => this.write('trace', a, b);

  write(level: Level, a: unknown, b?: unknown): void {
    try {
      const state = STATES.get(this);
      if (!state?.pino.isLevelEnabled(level)) return;
      const [msg, fields] = typeof a === 'string' || a === undefined ? [a, b] : [b, a];
      // A bound field wins: a per-line requestId/tenantId/userId is dropped and counted.
      const line = buildFields(fields, state.rules);
      let dupes = 0;
      for (const key of Object.keys(state.bound)) {
        if (Object.hasOwn(line, key)) {
          delete line[key];
          dupes++;
        }
      }
      if (dupes > 0) line.droppedFields = ((line.droppedFields as number) || 0) + dupes;
      const entry = { ...state.bound, ...line };
      state.pino[level](entry, state.messages.has(msg) ? (msg as string) : LOG.unlisted);
    } catch {
      // A broken destination: nothing better to do.
    }
  }
}

/** stdout, buffered: flushed by pino on exit, by `await flushLogs()` on a signal. One per process, shared
 * by every logger created without a destination (api, worker, jobs...), so flushing any of them
 * flushes all. Module-private: a raw stream would let callers write around the allowlist. */
let stdout: DestinationStream | undefined;
const stdoutDestination = () => (stdout ??= pino.destination({ dest: 1, sync: false }));

const SERVICE = /^[a-z][a-z0-9-]{0,39}$/;

/** The API's logger, named `service` (default `api`); or, given a LogSpec, a logger that accepts only
 * that service's messages and fields. */
export function createLogger<M extends string, F extends object, C = F>(
  level: LogLevel,
  destination: DestinationStream | undefined,
  spec: LogSpec<M, F, C>,
): ServiceLogger<M, F, C>;
// Last, so that ReturnType<typeof createLogger> stays AppLogger.
export function createLogger(
  level: LogLevel,
  dest?: DestinationStream,
  service?: string,
): AppLogger;
export function createLogger(
  level: LogLevel,
  destination: DestinationStream = stdoutDestination(),
  serviceOrSpec:
    | string
    | (Omit<LogSpec<string, object>, 'scope'> & { readonly scope?: readonly string[] }) = 'api',
): AppLogger {
  const spec = typeof serviceOrSpec === 'string' ? undefined : serviceOrSpec;
  const service = spec?.service ?? serviceOrSpec;
  if (typeof service !== 'string' || !SERVICE.test(service))
    throw new Error('invalid service name');
  const messages = new Set<unknown>([...(spec?.messages ?? Object.values(LOG)), LOG.unlisted]);
  const fields = Object.entries((spec?.fields ?? {}) as Record<string, FieldSpec>);
  for (const [name] of fields) checkFieldName(name);
  const rules: Rules = spec ? Object.fromEntries(fields.map(([k, f]) => [k, ruleOf(f)])) : RULES;
  const scopeNames: unknown = spec ? (spec.scope ?? []) : API_SCOPE;
  if (!Array.isArray(scopeNames) || !scopeNames.every((k) => Object.hasOwn(rules, k as string)))
    throw new Error('invalid scope');
  const scope: Rules = Object.fromEntries(
    Object.entries(rules).filter(([k]) => scopeNames.includes(k)),
  );
  const options = {
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label: string) => ({ level: label }) },
    serializers: { err: (e: unknown) => e }, // already built by errorFields
  };
  const bound = Object.freeze({});
  return new Logger({ pino: pino(options, destination), bound, messages, rules, scope });
}

/** The part of pino's async stdout stream (SonicBoom) that flushLogs uses. `_writing` is SonicBoom's
 * own flag for a write handed to the thread pool and not yet completed. */
interface Flushable {
  readonly _writing?: unknown;
  flushSync?: () => void;
  once?: (event: string, listener: () => void) => unknown;
  off?: (event: string, listener: () => void) => unknown;
}
/** How long flushLogs waits for a write in flight (then writes out the rest anyway). */
const FLUSH_TIMEOUT_MS = 1_000;

/** Writes out what `logger` still buffers, ending with the write in flight; never rejects (EAGAIN,
 * destroyed stream). The async stdout stream hands each line to the thread pool, and flushSync()
 * skips a line already handed over: a process ending right after (Nest re-raises SIGTERM after its
 * hooks) would lose it, typically the last line (`worker.stopped`, #107). So first wait, bounded,
 * for that write to complete ('drain', or 'error'), then write the rest synchronously. */
export async function flushLogs(
  logger: AppLogger | ServiceLogger<never, never, never>,
  timeoutMs = FLUSH_TIMEOUT_MS,
): Promise<void> {
  try {
    const stream = (STATES.get(logger)?.pino as unknown as Record<symbol, Flushable | undefined>)?.[
      pino.symbols.streamSym
    ];
    if (stream === undefined || typeof stream.flushSync !== 'function') return;
    if (stream._writing === true && stream.once !== undefined && stream.off !== undefined) {
      let done!: () => void;
      const settled = new Promise<void>((resolve) => (done = resolve));
      const timer = setTimeout(done, timeoutMs);
      stream.once('drain', done);
      stream.once('error', done);
      await settled;
      clearTimeout(timer);
      stream.off('drain', done);
      stream.off('error', done);
    }
    stream.flushSync();
  } catch {
    // The process is ending and stdout is gone or full.
  }
}
