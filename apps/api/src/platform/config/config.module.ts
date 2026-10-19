// Runtime configuration of the API: validation (loadApiConfig) and its Nest provider (API_CONFIG).
// platform/config is the only place in apps/api/src that reads process.env (definition-of-done §2,
// enforced by ESLint): processEnv() here, and the defaults of the database.ts parsers kept for the
// migration tooling. Everything else receives an ApiConfig or an explicit Env, so tests never
// mutate the global environment. The configuration is validated once, before Nest starts.
//
// Variables: NODE_ENV (development | test | production; unset or empty = production), DB_HOST,
// DB_PORT (default 5432), DB_NAME, DB_USER (default and only value spa_app), DB_PASSWORD (never a
// default). Only an explicit NODE_ENV=development|test adds DB_HOST=postgres and DB_NAME=spamkt, so
// a deployment that forgets NODE_ENV never points at the dev database. The HTTP port is not
// configurable: the topology fixes it (Caddy upstream, healthcheck, EXPOSE 3000). Errors name the
// variables, never their values. Migrator credentials are never part of the runtime configuration.
// Master-key variables (CRYPTO_MASTER_KEY, CRYPTO_MASTER_KEY_FILE, CRYPTO_MASTER_KEY_VERSION) are
// parsed by crypto.ts and validated here with the rest, so one error lists every bad variable.
// When the environment is the real process.env, CRYPTO_MASTER_KEY is removed from it once read. That
// keeps the key from children spawned later with the default env and from in-process dumps of
// process.env (error reporters, diagnostics). It does not change /proc/<pid>/environ (the kernel's
// copy taken at exec), the container config shown by `docker inspect`, or other secrets such as
// DB_PASSWORD; production should therefore use CRYPTO_MASTER_KEY_FILE. Because the variable is
// gone, the master-key result of a scrubbed environment is cached per environment object: a second
// loadApiConfig(process.env) reuses the first key (or the first error) and never falls back to the
// dev key.
import { type DynamicModule, Global, Inject, Module } from '@nestjs/common';
import { type ApiCryptoConfig, type CryptoConfigResult, parseCryptoConfig } from './crypto.js';
import { DatabaseConfigError, loadAppDatabaseConfig } from './database.js';

export type { ApiCryptoConfig } from './crypto.js';

export type Env = Readonly<Record<string, string | undefined>>;
export type NodeEnv = 'development' | 'test' | 'production';

export interface ApiDatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  /**
   * A function, as pg accepts (`new pg.Client(config.database)`): copies, spreads, JSON.stringify,
   * util.inspect and pino never contain the secret itself.
   */
  readonly password: () => string;
}

export interface ApiConfig {
  readonly nodeEnv: NodeEnv;
  /** spa_app connection settings (RLS applies); never the migrator's. */
  readonly database: ApiDatabaseConfig;
  /** Master key for envelope encryption; read it through platform/crypto's KeyProvider. */
  readonly crypto: ApiCryptoConfig;
}

/** The process environment. Code outside platform/config takes an Env or ApiConfig instead. */
export function processEnv(): Env {
  return process.env;
}

/** Non-secret defaults for every environment. */
const DEFAULTS: Env = { DB_PORT: '5432', DB_USER: 'spa_app' };
/** Where the database lives in the dev stack: only for an explicit NODE_ENV=development or test. */
const DEV_DEFAULTS: Env = { DB_HOST: 'postgres', DB_NAME: 'spamkt' };

export class ConfigError extends Error {
  override readonly name = 'ConfigError';

  constructor(
    /** Variables that are missing (unset or empty), including members of `missingOneOf` groups. */
    readonly missing: readonly string[],
    /** Variables that are set but invalid. Their values are deliberately not reported. */
    readonly invalid: readonly string[],
    /** Groups of alternative variables (exactly one must be set) of which none is set. */
    readonly missingOneOf: readonly (readonly string[])[] = [],
  ) {
    // Members of a one-of group are also in `missing`; the message names them once, as the group.
    const grouped = new Set(missingOneOf.flat());
    const alone = missing.filter((name) => !grouped.has(name));
    const parts = [
      alone.length > 0 && `missing ${alone.join(', ')}`,
      ...missingOneOf.map((names) => `missing one of ${names.join(', ')}`),
      invalid.length > 0 && `invalid ${invalid.join(', ')}`,
    ].filter(Boolean);
    super(`Invalid API configuration (${parts.join('; ')}); values are not shown`);
  }
}

/** Variables removed from the environment after loading when scrubbing (see the header). */
const SCRUBBED_VARIABLES = ['CRYPTO_MASTER_KEY'] as const;
/** Master-key result of each scrubbed environment, which no longer holds the inline key. */
const scrubbedCrypto = new WeakMap<Env, { production: boolean; result: CryptoConfigResult }>();

export interface LoadApiConfigOptions {
  /**
   * Delete CRYPTO_MASTER_KEY from `env` once read and cache the master-key result for this `env`
   * object, so later loads of it reuse the same key or error (see the header for what scrubbing
   * does and does not protect). Defaults to true exactly when `env` is the real process.env.
   */
  readonly scrubSecrets?: boolean;
}

/** Validates the whole runtime configuration at once, so a single error lists every bad variable. */
export function loadApiConfig(
  env: Env = processEnv(),
  { scrubSecrets = env === process.env }: LoadApiConfigOptions = {},
): ApiConfig {
  const nodeEnv = env.NODE_ENV === undefined || env.NODE_ENV === '' ? 'production' : env.NODE_ENV;
  if (nodeEnv !== 'development' && nodeEnv !== 'test' && nodeEnv !== 'production') {
    throw new ConfigError([], ['NODE_ENV']);
  }

  // An empty value counts as unset, so `DB_PORT=` in a .env falls back to the default (or is missing).
  const effective: Record<string, string | undefined> =
    nodeEnv === 'production' ? { ...DEFAULTS } : { ...DEFAULTS, ...DEV_DEFAULTS };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== '') effective[key] = value;
  }
  if (scrubSecrets) {
    const mutable = env as Record<string, string | undefined>;
    for (const name of SCRUBBED_VARIABLES) delete mutable[name];
  }

  const missing: string[] = [];
  const invalid: string[] = [];
  let database: ApiDatabaseConfig | undefined;
  try {
    const { password, ...location } = loadAppDatabaseConfig(effective);
    database = Object.freeze({ ...location, password: () => password });
  } catch (error) {
    if (!(error instanceof DatabaseConfigError)) throw error;
    for (const name of error.variables) {
      (effective[name] === undefined ? missing : invalid).push(name);
    }
  }
  const production = nodeEnv === 'production';
  // A result cached under development/test rules (possibly the dev key) is not reused once NODE_ENV
  // says production: re-parsing there fails closed, since the inline key is gone.
  const cached = scrubSecrets ? scrubbedCrypto.get(env) : undefined;
  const keyConfig =
    cached !== undefined && (cached.production || !production)
      ? cached.result
      : parseCryptoConfig(effective, production);
  if (scrubSecrets && keyConfig !== cached?.result) {
    scrubbedCrypto.set(env, { production, result: keyConfig });
  }
  if (!keyConfig.ok) {
    missing.push(...keyConfig.missing);
    invalid.push(...keyConfig.invalid);
  }
  if (database === undefined || !keyConfig.ok) {
    throw new ConfigError(missing, invalid, keyConfig.ok ? [] : keyConfig.missingOneOf);
  }
  return Object.freeze({ nodeEnv, database, crypto: keyConfig.value });
}

export const API_CONFIG = Symbol('API_CONFIG');

/** Constructor-parameter decorator: `constructor(@InjectApiConfig() config: ApiConfig)`. */
export const InjectApiConfig = (): ParameterDecorator => Inject(API_CONFIG);

@Global()
@Module({})
export class ApiConfigModule {
  static forRoot(config: ApiConfig): DynamicModule {
    // A frozen copy (the caller's object is left alone), so no provider can change settings another
    // one already read. The password and master key stay functions in the copy.
    const value: ApiConfig = Object.freeze({
      ...config,
      database: Object.freeze({ ...config.database }),
      crypto: Object.freeze({ ...config.crypto }),
    });
    return {
      module: ApiConfigModule,
      providers: [{ provide: API_CONFIG, useValue: value }],
      exports: [API_CONFIG],
    };
  }
}
