// Composes the supervisor (ADR 0001): configuration, the development stores under ZALO_DATA_DIR
// and the real fork of session/child. Importing it runs nothing; main.ts stays inert until j1.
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

/** Scope in argv (two UUIDs), credentials only in the IPC `start`; loader flags are inherited. */
export const forkChild = (account: GatewayAccount): SessionChild =>
  fork(CHILD_MODULE, [account.tenantId, account.channelAccountId], { serialization: 'json' });

/** The supervisor for `env`, not started. GatewayConfigError: invalid, or production (DB, S2). */
export function createSupervisor(env: Env, o: Partial<SupervisorDeps> = {}): Supervisor {
  const config = loadGatewayConfig(env);
  const dataDir = config.dataDir;
  if (dataDir === null) throw new GatewayConfigError({ ZALO_DATA_DIR: 'development only' });
  return new Supervisor({
    ...o, // each default below is built only when not overridden (no key file read then)
    accounts: o.accounts ?? config.accounts,
    fork: o.fork ?? forkChild,
    credentials:
      o.credentials ?? new DevCredentialStore(dataDir, fileKeyProvider(config.credentialsKeyFile)),
    quota: o.quota ?? new DevQuotaStore(dataDir, resolveSendLimits()), // the children's limits
    log: o.log ?? createGatewayLogger(config.logLevel),
  });
}
