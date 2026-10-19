// Runtime configuration of the API. platform/config is the only place in apps/api/src that reads
// process.env (definition-of-done §2; a test enforces it): processEnv() here, and the defaults of the
// database.ts parsers kept for the migration tooling. Everything else receives an ApiConfig (Nest:
// the API_CONFIG provider) or an explicit Env, so tests never mutate the global environment.
//
// Non-secret settings fixed by the topology (PORT, LOG_LEVEL, DB_PORT, DB_USER) have defaults
// everywhere; where the database lives (DB_HOST, DB_NAME) defaults only for an explicit
// NODE_ENV=development|test. Secrets (DB_PASSWORD) never have a default. Errors name the variables, never their
// values. Migrator credentials are not part of the runtime configuration (database.ts).
import { z } from 'zod';
import { inspect } from 'node:util';
import {
  type DatabaseConfig,
  DatabaseConfigError,
  loadAppDatabaseConfig,
  portSchema,
} from './database.js';

export type Env = Readonly<Record<string, string | undefined>>;

/** The process environment. Code outside platform/config takes an Env or ApiConfig instead. */
export function processEnv(): Env {
  return process.env;
}

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type NodeEnv = 'development' | 'test' | 'production';

export interface ApiConfig {
  nodeEnv: NodeEnv;
  /** HTTP port inside the container; Caddy forwards to api:3000. */
  port: number;
  /** Consumed by the pino logger (S0-04b). */
  logLevel: LogLevel;
  /** spa_app connection settings (RLS applies); never the migrator's. */
  database: DatabaseConfig;
}

/** Non-secret defaults for every environment: the topology fixes the port (Caddy → api:3000). */
const DEFAULTS: Env = { PORT: '3000', LOG_LEVEL: 'info', DB_PORT: '5432', DB_USER: 'spa_app' };
/** Where the service lives in the dev stack: only for an explicit NODE_ENV=development or test. */
const DEV_DEFAULTS: Env = { DB_HOST: 'postgres', DB_NAME: 'spamkt' };

const runtimeSchema = z.object({
  PORT: portSchema,
  LOG_LEVEL: z.enum(LOG_LEVELS),
});

export class ConfigError extends Error {
  override readonly name = 'ConfigError';

  constructor(
    /** Variables that are missing (unset or empty). */
    readonly missing: readonly string[],
    /** Variables that are set but invalid. Their values are deliberately not reported. */
    readonly invalid: readonly string[],
  ) {
    const parts = [
      missing.length > 0 && `missing ${missing.join(', ')}`,
      invalid.length > 0 && `invalid ${invalid.join(', ')}`,
    ].filter(Boolean);
    super(`Invalid API configuration (${parts.join('; ')}); values are not shown`);
  }
}

/**
 * JSON.stringify and util.inspect (hence pino and console) show the password as [redacted]. It
 * stays a plain enumerable field so `new pg.Client(config.database)` works; a spread copy loses
 * this protection, so pass the object itself.
 */
function redactPassword(database: DatabaseConfig): DatabaseConfig {
  const view = () => ({ ...database, password: '[redacted]' });
  return Object.defineProperties(database, {
    toJSON: { value: view },
    [inspect.custom]: { value: view },
  });
}

/**
 * Validates the whole runtime configuration at once, so a single error lists every bad variable.
 * Development defaults apply only to an explicit NODE_ENV=development or test: unset or empty means
 * production rules, so a deployment that forgets NODE_ENV never points at the dev database.
 */
export function loadApiConfig(env: Env = processEnv()): ApiConfig {
  const nodeEnv = env.NODE_ENV === undefined || env.NODE_ENV === '' ? 'production' : env.NODE_ENV;
  if (nodeEnv !== 'development' && nodeEnv !== 'test' && nodeEnv !== 'production') {
    throw new ConfigError([], ['NODE_ENV']);
  }

  // An empty value counts as unset, so `PORT=` in a .env falls back to the default (or is missing).
  const effective: Record<string, string | undefined> =
    nodeEnv === 'production' ? { ...DEFAULTS } : { ...DEFAULTS, ...DEV_DEFAULTS };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== '') effective[key] = value;
  }

  const runtime = runtimeSchema.safeParse(effective);
  // Paths only: zod issue messages can quote the received value.
  const badVars = runtime.success ? [] : runtime.error.issues.map((issue) => issue.path.join('.'));
  let database: DatabaseConfig | undefined;
  try {
    database = loadAppDatabaseConfig(effective);
  } catch (error) {
    if (!(error instanceof DatabaseConfigError)) throw error;
    badVars.push(...error.variables);
  }

  if (!runtime.success || database === undefined) {
    const vars = [...new Set(badVars)];
    throw new ConfigError(
      vars.filter((name) => effective[name] === undefined),
      vars.filter((name) => effective[name] !== undefined),
    );
  }
  return {
    nodeEnv,
    port: runtime.data.PORT,
    logLevel: runtime.data.LOG_LEVEL,
    database: redactPassword(database),
  };
}
