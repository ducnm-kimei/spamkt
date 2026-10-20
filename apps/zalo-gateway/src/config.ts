// The only gateway module reading process.env. Blank = unset. ZALO_ACCOUNTS (scope only),
// ZALO_DATA_DIR and ZALO_CREDENTIALS_KEY_FILE (path of the dev credential key, a Compose secret; the
// key itself never travels through the environment) are development only (production: DB, S2);
// other ZALO_* variables are rejected. Errors name variables, never values.
import { isAbsolute, normalize } from 'node:path';
import { type LogLevel, LOG_LEVELS } from '@spamkt/logger';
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

export interface GatewayConfig {
  readonly nodeEnv: NodeEnv;
  readonly logLevel: LogLevel;
  readonly accounts: readonly GatewayAccount[];
  readonly dataDir: string | null;
  /** Absolute path of the credential key file; null: no key, so no credential is saved or loaded. */
  readonly credentialsKeyFile: string | null;
}

const KEY_FILE = 'ZALO_CREDENTIALS_KEY_FILE';
const KNOWN = new Set(['ZALO_ACCOUNTS', 'ZALO_DATA_DIR', KEY_FILE]);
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
function parseJson(text: string): unknown {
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

  // As the API: unset or empty = production; whitespace only is invalid, never production.
  const rawEnv = env.NODE_ENV === '' ? undefined : env.NODE_ENV?.trim();
  let nodeEnv: NodeEnv = 'production';
  if (rawEnv === 'development' || rawEnv === 'test') nodeEnv = rawEnv;
  else if (rawEnv !== undefined && rawEnv !== 'production') reasons.NODE_ENV = 'not an environment';

  // Any case, as the API reads LOG_LEVEL.
  const rawLevel = value(env.LOG_LEVEL)?.toLowerCase() ?? 'info';
  const logLevel = LOG_LEVELS.find((level) => level === rawLevel) ?? 'info';
  if (logLevel !== rawLevel) reasons.LOG_LEVEL = 'not a log level';

  let accounts: GatewayAccount[] = [];
  let dataDir: string | null = null;
  let credentialsKeyFile: string | null = null;
  if (nodeEnv === 'production') {
    for (const name of KNOWN) {
      if (value(env[name]) !== undefined)
        reasons[name] = 'development only; production uses the DB (S2)';
    }
  } else {
    const accountsJson = value(env.ZALO_ACCOUNTS);
    if (accountsJson !== undefined) {
      const parsed = accountsSchema.safeParse(parseJson(accountsJson));
      if (parsed.success) accounts = parsed.data;
      else reasons.ZALO_ACCOUNTS = 'not a list of unique { tenantId, channelAccountId }';
    }
    const dir = value(env.ZALO_DATA_DIR);
    dataDir = dir === undefined ? '/data' : normalize(dir);
    if (!isAbsolute(dataDir)) reasons.ZALO_DATA_DIR = 'not an absolute path';
    const keyFile = value(env[KEY_FILE]);
    credentialsKeyFile = keyFile === undefined ? null : normalize(keyFile);
    if (keyFile !== undefined && !isAbsolute(keyFile)) reasons[KEY_FILE] = 'not an absolute path';
  }

  if (Object.keys(reasons).length > 0) throw new GatewayConfigError(reasons);
  return Object.freeze({
    nodeEnv,
    logLevel,
    accounts: Object.freeze(accounts),
    dataDir,
    credentialsKeyFile,
  });
}
