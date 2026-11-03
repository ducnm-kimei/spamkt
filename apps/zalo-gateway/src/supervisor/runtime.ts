// The supervisor (ADR 0001) from config, dev stores and the real child fork; inert until j1.
import { fork } from 'node:child_process';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSendLimits } from '../channel/send-limits.js';
import {
  type Env,
  type GatewayAccount,
  type GatewayConfig,
  GatewayConfigError,
  loadGatewayConfig,
} from '../config.js';
import { createGatewayLogger } from '../logger.js';
import { fileKeyProvider } from '../session/credential-key.js';
import { DevCredentialStore } from '../session/credentials.js';
import { DevQuotaStore } from './quota-store.js';
import { type SessionChild, Supervisor, type SupervisorDeps } from './supervisor.js';

export const CHILD_MODULE = fileURLToPath(
  new URL(`../session/child${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);

/** What the child reads (config.ts): never the key file, the account list or other secrets. */
const CHILD_ENV =
  'NODE_ENV LOG_LEVEL REDIS_HOST REDIS_PORT REDIS_DB REDIS_PASSWORD ZALO_STREAM_TRIM_AGE_HOURS ZALO_DEAD_PIN_MAX_HOURS'.split(
    ' ',
  );
const REFUSED = ['REDIS_USERNAME', 'REDIS_TLS', 'REDIS_TLS_CA_FILE']; // the child refuses them too
/**
 * Non-secret process runtime (#118); a private CA the child needs to log in. No HTTP(S)_PROXY or
 * NO_PROXY: Node ignores them without NODE_USE_ENV_PROXY, zca-js needs an explicit agent and a proxy
 * URL may carry credentials. An outbound proxy for the child is a follow-up for such a deployment.
 */
const RUNTIME = ['PATH', 'HOME', 'TMPDIR', 'NODE_EXTRA_CA_CERTS'];
export const childEnv = (env: Env) =>
  Object.fromEntries(
    [...CHILD_ENV, ...REFUSED, ...RUNTIME].flatMap((k) => (env[k] ? [[k, env[k]]] : [])),
  );

/** Scope in argv (two UUIDs), credentials only in the IPC `start`; loader flags are inherited. */
export function forkChild(env: Env): (account: GatewayAccount) => SessionChild {
  const options = { serialization: 'json', env: childEnv(env) } as const;
  return (account) => fork(CHILD_MODULE, [account.tenantId, account.channelAccountId], options);
}

/** `config`: already parsed from `env` (main.ts), else parsed here; `env` itself only for the child. */
export function createSupervisor(
  env: Env,
  o: Partial<SupervisorDeps> = {},
  config: GatewayConfig = loadGatewayConfig(env),
): Supervisor {
  const dataDir = config.dataDir;
  if (dataDir === null) throw new GatewayConfigError({ ZALO_DATA_DIR: 'development only' });
  return new Supervisor({
    ...o, // each default below is built only when not overridden (no key file read then)
    accounts: o.accounts ?? config.accounts,
    fork: o.fork ?? forkChild(env),
    credentials:
      o.credentials ?? new DevCredentialStore(dataDir, fileKeyProvider(config.credentialsKeyFile)),
    quota: o.quota ?? new DevQuotaStore(dataDir, resolveSendLimits()), // the children's limits
    log: o.log ?? createGatewayLogger(config.logLevel),
  });
}
