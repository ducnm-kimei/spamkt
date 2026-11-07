// The only gateway environment boundary. DB_GATEWAY_PASSWORD selects database accounts and
// tenant-DEK encrypted sessions; production requires it and file-based master keys. Dev accounts
// select file mode outside production, even with Compose DB credentials. ZALO_DATA_DIR holds quota only
// in DB mode. Redis and crypto secrets are functions: inspection/JSON never reveal their bytes.
import { isAbsolute, normalize } from 'node:path';
import { type LogLevel, LOG_LEVELS } from '@spamkt/logger';
import { parseCryptoConfig, type CryptoConfig } from '@spamkt/shared/crypto';
import { z } from 'zod';

export type Env = Readonly<Record<string, string | undefined>>;
export type NodeEnv = 'development' | 'test' | 'production';

/** A scope UUID, lowercased (as Postgres returns it) so case never changes a match or a file name. */
export const scopeId = z.uuid().transform((id) => id.toLowerCase());
const accountSchema = z.strictObject({
  tenantId: scopeId,
  channelAccountId: scopeId,
  kind: z.literal('zalo_personal').default('zalo_personal'), // zalo_oa: Phase 2, not implemented
});
/** One Zalo account the gateway runs; never holds session secrets. */
export type GatewayAccount = Readonly<z.infer<typeof accountSchema>>;
export const MAX_ACCOUNTS = 50;
const accountsSchema = z
  .array(accountSchema)
  .max(MAX_ACCOUNTS)
  .refine((list) => new Set(list.map((a) => a.channelAccountId)).size === list.length);

export type GatewayDbConfig = NonNullable<ReturnType<typeof readDb>>;

export interface GatewayConfig {
  readonly db: GatewayDbConfig | null;
  readonly crypto: CryptoConfig | null;
  readonly nodeEnv: NodeEnv;
  readonly logLevel: LogLevel;
  readonly accounts: readonly GatewayAccount[];
  readonly dataDir: string | null;
  /** Absolute path of the credential key file; null: no key, so no credential is saved or loaded. */
  readonly credentialsKeyFile: string | null;
  readonly redis: GatewayRedisConfig;
  readonly streamTrimAgeMs: number;
  readonly deadPinMaxMs: number;
  /** The development QR page's listener; null: off (always in production). */
  readonly devHttp: DevHttpConfig | null;
  /** DEV/TEST ONLY (S2-21d, `make smoke-zalo`): children run the file-driven fake SDK of
   * testing/smoke-zca.ts from this directory instead of Zalo; null: real zca-js (always in production). */
  readonly scriptedSdkDir: string | null;
}

export interface GatewayRedisConfig {
  readonly host: string;
  readonly port: number;
  readonly db: number;
  /** A function, so that logging the config never prints it; null: no AUTH. */
  readonly password: (() => string) | null;
}

/** Inside the dev container only; the host side is Compose's 127.0.0.1 port mapping. */
export const DEV_HTTP = Object.freeze({ host: '0.0.0.0', port: 58080 });
export const DEV_HTTP_ORIGINS = Object.freeze(['http://127.0.0.1:58080', 'http://localhost:58080']);
export type DevHttpConfig = typeof DEV_HTTP & { readonly origins: readonly string[] };
/** A loopback http origin as browsers send it (explicit port, no path): the published address. */
const devOrigin = (o: string) =>
  URL.parse(o)?.origin === o && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(o);

const KEY_FILE = 'ZALO_CREDENTIALS_KEY_FILE';
const ORIGINS = 'ZALO_DEV_HTTP_ORIGIN';
const SCRIPTED = 'ZALO_SCRIPTED_SDK_DIR';
const DEV_ONLY = new Set(['ZALO_ACCOUNTS', KEY_FILE, 'ZALO_DEV_HTTP', ORIGINS, SCRIPTED]);
const KNOWN = new Set([
  ...DEV_ONLY,
  'ZALO_DATA_DIR',
  'ZALO_STREAM_TRIM_AGE_HOURS',
  'ZALO_DEAD_PIN_MAX_HOURS',
]);
/** Digits only (no sign, exponent, hex or fraction), within [min, max]; else undefined. */
const intIn = (v: string, min: number, max: number): number | undefined => {
  const n = /^\d{1,5}$/.test(v) ? Number(v) : NaN;
  return n >= min && n <= max ? n : undefined;
};
export class GatewayConfigError extends Error {
  override readonly name = 'GatewayConfigError';
  readonly code = 'CONFIG_INVALID';

  /** Keys: the invalid variables. Values: fixed text, never derived from the variable's value. */
  constructor(readonly reasons: Readonly<Record<string, string>>) {
    const named = Object.entries(reasons).map(([name, why]) => `${name} (${why})`);
    super(`Invalid gateway configuration: ${named.join(', ')}; values are not shown`);
  }
}

/** A variable's value without surrounding whitespace (as the API reads its variables), or
 * undefined when unset, empty or whitespace only: `/data ` is `/data`, never another directory. */
const value = (v: string | undefined): string | undefined => v?.trim() || undefined;
/** JSON.parse quotes its input in the error, so the error is dropped. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function loadGatewayConfig(env: Env = process.env): GatewayConfig {
  const reasons: Record<string, string> = {};
  for (const name of Object.keys(env).sort()) {
    if (name.startsWith('ZALO_') && !KNOWN.has(name) && value(env[name]) !== undefined) {
      reasons[name] = 'unknown variable; session secrets never come from the environment';
    }
  }

  const runtime = readSessionConfig(env, reasons);
  const { nodeEnv } = runtime;

  let accounts: GatewayAccount[] = [];
  const dataDir = normalize(value(env.ZALO_DATA_DIR) ?? '/data');
  if (!isAbsolute(dataDir)) reasons.ZALO_DATA_DIR = 'not an absolute path';
  let credentialsKeyFile: string | null = null;
  let devHttp: DevHttpConfig | null = null;
  let scriptedSdkDir: string | null = null;
  if (nodeEnv === 'production') {
    for (const name of DEV_ONLY) {
      const set = value(env[name]);
      // Switching the dev QR page off is harmless anywhere (a shared .env); only enabling it is not.
      // With it off, its origins have no effect: ignored, never refused.
      const off = (value(env.ZALO_DEV_HTTP) ?? 'false') === 'false';
      if (set !== undefined && !(off && (name === 'ZALO_DEV_HTTP' || name === ORIGINS))) {
        reasons[name] = 'development only; production uses the DB (S2)';
      }
    }
  } else {
    const accountsJson = value(env.ZALO_ACCOUNTS);
    if (accountsJson !== undefined) {
      const parsed = accountsSchema.safeParse(parseJson(accountsJson));
      if (parsed.success) accounts = parsed.data;
      else reasons.ZALO_ACCOUNTS = 'not a list of unique { tenantId, channelAccountId }';
    }
    const keyFile = value(env[KEY_FILE]);
    credentialsKeyFile = keyFile === undefined ? null : normalize(keyFile);
    if (keyFile !== undefined && !isAbsolute(keyFile)) reasons[KEY_FILE] = 'not an absolute path';
    const http = value(env.ZALO_DEV_HTTP) ?? 'false';
    const list = value(env[ORIGINS])?.split(',');
    const origins = Object.freeze(list?.map((o) => o.trim()) ?? [...DEV_HTTP_ORIGINS]);
    if (http === 'true' && !origins.every(devOrigin)) reasons[ORIGINS] = 'not loopback origins';
    devHttp = http === 'true' ? Object.freeze({ ...DEV_HTTP, origins }) : null;
    if (http !== 'true' && http !== 'false') reasons.ZALO_DEV_HTTP = 'not true or false';
    const scripted = value(env[SCRIPTED]);
    scriptedSdkDir = scripted === undefined ? null : normalize(scripted);
    if (scripted !== undefined && !isAbsolute(scripted)) reasons[SCRIPTED] = 'not an absolute path';
  }

  const fileMode = nodeEnv !== 'production' && value(env.ZALO_ACCOUNTS) !== undefined;
  const db = fileMode ? null : readDb(env, nodeEnv, reasons);
  let crypto: CryptoConfig | null = null;
  if (db) {
    const parsed = parseCryptoConfig(env, nodeEnv === 'production');
    if (parsed.ok) crypto = parsed.value;
    else
      for (const name of [...parsed.missing, ...parsed.invalid])
        reasons[name] = 'invalid crypto configuration';
    for (const name of ['ZALO_ACCOUNTS', KEY_FILE]) {
      if (value(env[name])) reasons[name] = 'not with the database account source';
    }
  }
  if (Object.keys(reasons).length > 0) throw new GatewayConfigError(reasons);
  return Object.freeze({
    db,
    crypto,
    accounts: Object.freeze(accounts),
    dataDir,
    credentialsKeyFile,
    ...runtime,
    devHttp,
    scriptedSdkDir,
  });
}

/** Child runtime only: no account directory, database or master-key configuration. */
export function loadChildConfig(env: Env) {
  const reasons: Record<string, string> = {};
  const config = readSessionConfig(env, reasons);
  if (Object.keys(reasons).length) throw new GatewayConfigError(reasons);
  return config;
}

function readSessionConfig(env: Env, reasons: Record<string, string>) {
  // As the API: unset or empty = production; whitespace only is invalid, never production.
  const rawEnv = env.NODE_ENV === '' ? undefined : env.NODE_ENV?.trim();
  let nodeEnv: NodeEnv = 'production';
  if (rawEnv === 'development' || rawEnv === 'test') nodeEnv = rawEnv;
  else if (rawEnv !== undefined && rawEnv !== 'production') reasons.NODE_ENV = 'not an environment';

  // Any case, as the API reads LOG_LEVEL.
  const rawLevel = value(env.LOG_LEVEL)?.toLowerCase() ?? 'info';
  const logLevel = LOG_LEVELS.find((level) => level === rawLevel) ?? 'info';
  if (logLevel !== rawLevel) reasons.LOG_LEVEL = 'not a log level';

  const hours = intIn(value(env.ZALO_STREAM_TRIM_AGE_HOURS) ?? '72', 1, 720);
  if (hours === undefined) reasons.ZALO_STREAM_TRIM_AGE_HOURS = 'not an hour count 1-720';
  // Keep pins within the minimum raw-event retention (30 days), even with longer DB retention.
  const pinHours = intIn(value(env.ZALO_DEAD_PIN_MAX_HOURS) ?? '168', 1, 720);
  if (pinHours === undefined) reasons.ZALO_DEAD_PIN_MAX_HOURS = 'not an hour count 1-720';
  const redis = readRedis(env, nodeEnv, reasons);
  return Object.freeze({
    nodeEnv,
    logLevel,
    redis,
    streamTrimAgeMs: hours! * 3_600_000,
    deadPinMaxMs: pinHours! * 3_600_000,
  });
}

/** The Redis connection (event stream, quota store); adds to `reasons` what it refuses. */
function readRedis(env: Env, nodeEnv: NodeEnv, reasons: Record<string, string>) {
  const host = value(env.REDIS_HOST) ?? (nodeEnv === 'production' ? undefined : 'redis');
  if (host === undefined) reasons.REDIS_HOST = 'required in production';
  const port = intIn(value(env.REDIS_PORT) ?? '6379', 1, 65_535);
  if (port === undefined) reasons.REDIS_PORT = 'not a port';
  const db = intIn(value(env.REDIS_DB) ?? '0', 0, 15);
  if (db === undefined) reasons.REDIS_DB = 'not a database number 0-15';
  for (const name of ['REDIS_USERNAME', 'REDIS_TLS', 'REDIS_TLS_CA_FILE']) {
    const set = value(env[name]);
    if (set !== undefined && !(name === 'REDIS_TLS' && set === 'false')) {
      reasons[name] = 'not supported by the gateway yet';
    }
  }
  const password = env.REDIS_PASSWORD === '' ? undefined : env.REDIS_PASSWORD; // verbatim, as the API
  return Object.freeze({
    host: host ?? '',
    port: port ?? 0,
    db: db ?? 0,
    password: password === undefined ? null : () => password,
  });
}

function readDb(env: Env, nodeEnv: NodeEnv, reasons: Record<string, string>) {
  const password = env.DB_GATEWAY_PASSWORD;
  if (!value(password)) {
    if (nodeEnv === 'production') reasons.DB_GATEWAY_PASSWORD = 'required in production';
    return null;
  }
  for (const name of ['DB_HOST', 'DB_NAME']) if (!value(env[name])) reasons[name] = 'required';
  const port = intIn(value(env.DB_PORT) ?? '5432', 1, 65535);
  const max = intIn(value(env.DB_POOL_MAX) ?? '4', 1, 20);
  if (port === undefined) reasons.DB_PORT = 'not a port';
  if (max === undefined) reasons.DB_POOL_MAX = 'not a pool size 1-20';
  return Object.freeze({
    host: value(env.DB_HOST) ?? '',
    port: port ?? 0,
    database: value(env.DB_NAME) ?? '',
    user: value(env.DB_GATEWAY_USER) ?? 'spa_gateway',
    password: () => password!,
    max: max ?? 0,
  });
}
