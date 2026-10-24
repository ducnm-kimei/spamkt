// Database connection settings: the only parsers of DB_* in the API. The runtime reads them through
// loadApiConfig() (config.module.ts); the migration tooling and tests call these parsers directly.
//
// Separate parsers so the runtime and tests never need migration secrets (CLAUDE.md invariant 1):
//   loadAppDatabaseConfig()       spa_app (RLS applies). api, tools, Vitest: DB_USER / DB_PASSWORD
//                                 (DB_PORT, DB_USER and DB_POOL_MAX have defaults).
//   loadMigratorDatabaseConfig()  spa_migrator, owner of the schema. Only the Compose `migrate`
//                                 service sets DB_MIGRATOR_USER / DB_MIGRATOR_PASSWORD.
//   loadRelayDatabaseConfig()     spa_relay, the outbox relay (S0-08): DB_RELAY_USER /
//                                 DB_RELAY_PASSWORD, set for the worker and the test tools only.
//   loadPlatformDatabaseConfig()  spa_platform, Super Admin (S1-03): DB_PLATFORM_USER /
//                                 DB_PLATFORM_PASSWORD only, at the validated spa_app location (same
//                                 server and database). Validated at api startup (main()); never
//                                 read by the worker, the seed or generation.
// Errors name the offending variables, never their values (passwords must not reach logs).
import { z } from 'zod';

export interface DatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
}

type Env = Record<string, string | undefined>;

/** TCP port, digits only: "5432abc", "1e3", " 5432" and "0x10" are refused (no Number() coercion).
 * Shared with the other service settings (REDIS_PORT in config.module.ts). */
export const portSchema = z
  .string()
  .regex(/^\d{1,5}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(65_535));

/** A non-blank value, trimmed (hosts, names). */
export const required = z.string().trim().min(1);
const location = z.object({
  DB_HOST: required,
  DB_PORT: portSchema,
  DB_NAME: required,
});
// The password is taken verbatim (no trim): it may legitimately contain spaces.
const password = z.string().min(1);

const appSchema = location.extend({
  // The application role is fixed: a misconfigured env must not run the app as another role.
  DB_USER: z.literal('spa_app'),
  DB_PASSWORD: password,
  DB_POOL_MAX: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(100)),
});

/** Size of the spa_app pool of withTenant when DB_POOL_MAX is unset. */
export const DEFAULT_DB_POOL_MAX = 10;
/**
 * Defaults of the spa_app settings, applied by loadAppDatabaseConfig itself, so loadApiConfig (which
 * builds the API's pool settings) and every direct caller (tools, tests) agree (#30). Never a
 * password, host or database name.
 */
export const APP_DATABASE_DEFAULTS = {
  DB_PORT: '5432',
  DB_USER: 'spa_app',
  DB_POOL_MAX: String(DEFAULT_DB_POOL_MAX),
} as const;

const migratorSchema = location.extend({
  DB_MIGRATOR_USER: z.literal('spa_migrator'),
  DB_MIGRATOR_PASSWORD: password,
});

const relaySchema = location.extend({
  DB_RELAY_USER: z.literal('spa_relay'),
  DB_RELAY_PASSWORD: password,
});

const platformSchema = z.object({
  DB_PLATFORM_USER: z.literal('spa_platform'),
  DB_PLATFORM_PASSWORD: password,
});

export class DatabaseConfigError extends Error {
  override readonly name = 'DatabaseConfigError';

  /** Offending variable names (never their values), for loadApiConfig's combined error. */
  constructor(
    purpose: string,
    readonly variables: readonly string[],
  ) {
    super(`Invalid ${purpose} database configuration: ${variables.join(', ')}`);
  }
}

function parse<S extends z.ZodType>(schema: S, env: Env, purpose: string): z.output<S> {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Paths only: zod issue messages can quote the received value.
    const vars = [...new Set(result.error.issues.map((issue) => issue.path.join('.')))];
    throw new DatabaseConfigError(purpose, vars);
  }
  return result.data;
}

/** spa_app settings plus the size of withTenant's pool (DB_POOL_MAX). */
export interface AppDatabaseConfig extends DatabaseConfig {
  readonly poolMax: number;
}

/** spa_app settings; an empty value counts as unset (then APP_DATABASE_DEFAULTS, or missing). */
export function loadAppDatabaseConfig(env: Env = process.env): AppDatabaseConfig {
  const set = Object.entries(env).filter(([, value]) => value !== undefined && value !== '');
  const c = parse(
    appSchema,
    { ...APP_DATABASE_DEFAULTS, ...Object.fromEntries(set) },
    'application',
  );
  return {
    host: c.DB_HOST,
    port: c.DB_PORT,
    database: c.DB_NAME,
    user: c.DB_USER,
    password: c.DB_PASSWORD,
    poolMax: c.DB_POOL_MAX,
  };
}

export function loadMigratorDatabaseConfig(env: Env = process.env): DatabaseConfig {
  const c = parse(migratorSchema, env, 'migration');
  return {
    host: c.DB_HOST,
    port: c.DB_PORT,
    database: c.DB_NAME,
    user: c.DB_MIGRATOR_USER,
    password: c.DB_MIGRATOR_PASSWORD,
  };
}

/** spa_relay settings: the password is a function (like ApiDatabaseConfig), so JSON, util.inspect,
 * logs and spread copies never contain it, yet a copy still connects (pg accepts a password function). */
export interface RelayDatabaseConfig extends Omit<DatabaseConfig, 'password'> {
  readonly password: () => string;
}

export function loadRelayDatabaseConfig(env: Env = process.env): RelayDatabaseConfig {
  const c = parse(relaySchema, env, 'outbox relay');
  const secret = c.DB_RELAY_PASSWORD;
  return Object.freeze({
    host: c.DB_HOST,
    port: c.DB_PORT,
    database: c.DB_NAME,
    user: c.DB_RELAY_USER,
    password: () => secret,
  });
}

/** Where spa_app connects; spa_platform connects to exactly the same place. */
export type DatabaseLocation = Pick<DatabaseConfig, 'host' | 'port' | 'database'>;

/** spa_platform settings (CLAUDE.md invariant 1 exception 3), password hidden like the relay's. */
export type PlatformDatabaseConfig = RelayDatabaseConfig;

/** spa_platform credentials from `env`, at `at` (the validated spa_app location, never DB_* again). */
export function loadPlatformDatabaseConfig(
  at: DatabaseLocation,
  env: Env = process.env,
): PlatformDatabaseConfig {
  const c = parse(platformSchema, env, 'platform');
  const secret = c.DB_PLATFORM_PASSWORD;
  return Object.freeze({
    host: at.host,
    port: at.port,
    database: at.database,
    user: c.DB_PLATFORM_USER,
    password: () => secret,
  });
}
