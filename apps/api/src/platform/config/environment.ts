// Runtime configuration of the API. platform/config is the only place in apps/api/src that reads
// process.env (definition-of-done §2; a test enforces it): processEnv() here, and the defaults of the
// database.ts parsers kept for the migration tooling. Everything else receives an ApiConfig (Nest:
// the API_CONFIG provider) or an explicit Env, so tests never mutate the global environment.
//
// Development and test get defaults for non-secret settings; production must set every variable
// explicitly. Secrets (DB_PASSWORD) never have a default. Errors name the variables, never their
// values. Migrator credentials are not part of the runtime configuration (database.ts).
import { z } from 'zod';
import { type DatabaseConfig, DatabaseConfigError, loadAppDatabaseConfig } from './database.js';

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

/** Non-secret defaults for development and test; production gets none. */
const DEV_DEFAULTS: Env = {
  PORT: '3000',
  LOG_LEVEL: 'info',
  DB_HOST: 'postgres',
  DB_PORT: '5432',
  DB_NAME: 'spamkt',
  DB_USER: 'spa_app',
};

// Same digits-only rule as DB_PORT would accept, but strict: "3000abc", "1e3" and " 80" are refused.
const port = z
  .string()
  .regex(/^\d{1,5}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(65_535));

const runtimeSchema = z.object({
  PORT: port,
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

const NODE_ENVS: readonly string[] = ['development', 'test', 'production'] satisfies NodeEnv[];

/**
 * Validates the whole runtime configuration at once, so a single error lists every bad variable.
 * NODE_ENV defaults to development (the dev image does not set it; the runtime image sets production).
 */
export function loadApiConfig(env: Env = processEnv()): ApiConfig {
  const rawNodeEnv =
    env.NODE_ENV === undefined || env.NODE_ENV === '' ? 'development' : env.NODE_ENV;
  const badVars: string[] = [];
  if (!NODE_ENVS.includes(rawNodeEnv)) badVars.push('NODE_ENV');
  const nodeEnv = (badVars.length > 0 ? 'production' : rawNodeEnv) as NodeEnv;

  // An empty value counts as unset, so `PORT=` in a .env falls back to the default (or is missing).
  const effective: Record<string, string | undefined> =
    nodeEnv === 'production' ? {} : { ...DEV_DEFAULTS };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== '') effective[key] = value;
  }

  const runtime = runtimeSchema.safeParse(effective);
  if (!runtime.success) {
    // Paths only: zod issue messages can quote the received value.
    badVars.push(...runtime.error.issues.map((issue) => issue.path.join('.')));
  }
  let database: DatabaseConfig | undefined;
  try {
    database = loadAppDatabaseConfig(effective);
  } catch (error) {
    if (!(error instanceof DatabaseConfigError)) throw error;
    badVars.push(...error.variables);
  }

  if (!runtime.success || database === undefined || badVars.length > 0) {
    const vars = [...new Set(badVars)];
    throw new ConfigError(
      vars.filter((name) => effective[name] === undefined),
      vars.filter((name) => effective[name] !== undefined),
    );
  }
  return { nodeEnv, port: runtime.data.PORT, logLevel: runtime.data.LOG_LEVEL, database };
}
