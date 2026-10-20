// Gateway configuration, validated once at startup; the only gateway module reading process.env.
// NODE_ENV (unset/empty = production), LOG_LEVEL (info), ZALO_ACCOUNTS (JSON [{ tenantId,
// channelAccountId }], default []), ZALO_DATA_DIR (absolute, default /data). Accounts are scope only:
// a cookie/imei key or an unknown ZALO_* variable is rejected, so no session secret travels through
// the environment (`docker inspect`). Both are development only (no DB in S0); production will read
// accounts and encrypted sessions from the DB (S2). Errors name variables, never values.
import { isAbsolute, normalize } from 'node:path';
import { type LogLevel, LOG_LEVELS } from '@spamkt/logger';
import { z } from 'zod';

export type Env = Readonly<Record<string, string | undefined>>;
export type NodeEnv = 'development' | 'test' | 'production';

const accountSchema = z.strictObject({
  tenantId: z.uuid(),
  channelAccountId: z.uuid(),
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
  /** Development session files live under it; null in production. */
  readonly dataDir: string | null;
}

const KNOWN = new Set(['ZALO_ACCOUNTS', 'ZALO_DATA_DIR']);
export class GatewayConfigError extends Error {
  override readonly name = 'GatewayConfigError';
  readonly code = 'CONFIG_INVALID';

  /** Keys: the invalid variables. Values: fixed text, never derived from the variable's value. */
  constructor(readonly reasons: Readonly<Record<string, string>>) {
    const named = Object.entries(reasons).map(([name, why]) => `${name} (${why})`);
    super(`Invalid gateway configuration: ${named.join(', ')}; values are not shown`);
  }
}

const blank = (v: string | undefined): v is undefined => v === undefined || v.trim() === '';
/** JSON.parse quotes its input in the error, so the error is dropped. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Throws GatewayConfigError naming every invalid variable. */
export function loadGatewayConfig(env: Env = process.env): GatewayConfig {
  const reasons: Record<string, string> = {};
  for (const name of Object.keys(env).sort()) {
    if (name.startsWith('ZALO_') && !KNOWN.has(name)) {
      reasons[name] = 'unknown variable; session secrets never come from the environment';
    }
  }

  const rawEnv = env.NODE_ENV;
  let nodeEnv: NodeEnv = 'production';
  if (rawEnv === 'development' || rawEnv === 'test') nodeEnv = rawEnv;
  else if (!blank(rawEnv) && rawEnv !== 'production') reasons.NODE_ENV = 'not an environment';

  const rawLevel = blank(env.LOG_LEVEL) ? 'info' : env.LOG_LEVEL;
  const logLevel = LOG_LEVELS.find((level) => level === rawLevel) ?? 'info';
  if (logLevel !== rawLevel) reasons.LOG_LEVEL = 'not a log level';

  let accounts: GatewayAccount[] = [];
  let dataDir: string | null = null;
  if (nodeEnv === 'production') {
    for (const name of KNOWN) {
      if (env[name] !== undefined) reasons[name] = 'development only; production uses the DB (S2)';
    }
  } else {
    if (!blank(env.ZALO_ACCOUNTS)) {
      const parsed = accountsSchema.safeParse(parseJson(env.ZALO_ACCOUNTS));
      if (parsed.success) accounts = parsed.data;
      else reasons.ZALO_ACCOUNTS = 'not a list of unique { tenantId, channelAccountId }';
    }
    dataDir = blank(env.ZALO_DATA_DIR) ? '/data' : normalize(env.ZALO_DATA_DIR);
    if (!isAbsolute(dataDir)) reasons.ZALO_DATA_DIR = 'not an absolute path';
  }

  if (Object.keys(reasons).length > 0) throw new GatewayConfigError(reasons);
  return Object.freeze({ nodeEnv, logLevel, accounts: Object.freeze(accounts), dataDir });
}
