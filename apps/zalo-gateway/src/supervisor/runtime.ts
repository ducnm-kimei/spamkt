// Composes the supervisor (ADR 0001): the gateway configuration, the development stores under
// ZALO_DATA_DIR (credentials sealed with the ZALO_CREDENTIALS_KEY_FILE key, quota) and the real fork
// of session/child. Importing it runs nothing; main.ts stays inert until the gateway is switched on
// (j1). The child gets its scope in argv (two UUIDs) and its credentials only in the IPC `start`.
import { fork } from 'node:child_process';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSendLimits } from '../channel/send-limits.js';
import { type Env, type GatewayAccount, GatewayConfigError, loadGatewayConfig } from '../config.js';
import { createGatewayLogger } from '../logger.js';
import { fileKeyProvider } from '../session/credential-key.js';
import { DevCredentialStore } from '../session/credentials.js';
import { DevQuotaStore } from './quota-store.js';
import { type SessionChild, Supervisor, type SupervisorDeps } from './supervisor.js';

/** session/child with this module's own extension: .ts from source (dev loader), .js from dist. */
export const CHILD_MODULE = fileURLToPath(
  new URL(`../session/child${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);

/** One account's child; it inherits the loader flags (execArgv) and the environment (no secret). */
export const forkChild = (account: GatewayAccount): SessionChild =>
  fork(CHILD_MODULE, [account.tenantId, account.channelAccountId], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    serialization: 'json',
  });

/**
 * The supervisor for `env` (not started). GatewayConfigError when the configuration is invalid or
 * has no development data directory (production stores come with the DB, S2).
 */
export function createSupervisor(env: Env, overrides: Partial<SupervisorDeps> = {}): Supervisor {
  const config = loadGatewayConfig(env);
  const { dataDir } = config;
  if (dataDir === null) {
    throw new GatewayConfigError({
      ZALO_DATA_DIR: 'development only; production uses the DB (S2)',
    });
  }
  return new Supervisor({
    accounts: config.accounts,
    fork: forkChild,
    credentials: new DevCredentialStore(dataDir, fileKeyProvider(config.credentialsKeyFile)),
    // The limits the children resolve too (Q-01: never loosened here).
    quota: new DevQuotaStore(dataDir, resolveSendLimits()),
    log: createGatewayLogger(config.logLevel),
    ...overrides,
  });
}
