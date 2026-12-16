// The supervisor (ADR 0001) from config, dev stores and the real child fork; inert until j1.
import { fork } from 'node:child_process';
import type { Redis } from 'ioredis';
import { connectRedis } from '../stream.js';
import { QrStore } from './qr-store.js';
import { CommandSubscriber } from './commands.js';
import { SendCommandServer } from './send-server.js';
import type { VerificationSend } from '../channel/send-queue.js';
import { ProfileServer } from './profile-server.js';
import { LookupServer } from './lookup-server.js';
import { redisStatusStream, type StatusStream } from './status-stream.js';
import { existsSync, mkdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSendLimits } from '../channel/send-limits.js';
import {
  type Env,
  type GatewayAccount,
  type GatewayConfig,
  MAX_ACCOUNTS,
  loadGatewayConfig,
  scopeId,
} from '../config.js';
import { createGatewayDb, type GatewayDb } from '../db/gateway-db.js';
import { DbCredentialStore } from '../session/db-credentials.js';
import { ContactSync } from './contact-sync.js';
import { systemScheduler } from '../session/lifecycle.js';
import { GATEWAY_LOG, createGatewayLogger } from '../logger.js';
import { fileKeyProvider } from '../session/credential-key.js';
import { DevCredentialStore } from '../session/credentials.js';
import { DevQuotaStore } from './quota-store.js';
import { type SessionChild, Supervisor, type SupervisorDeps } from './supervisor.js';

const EXT = extname(fileURLToPath(import.meta.url));
export const CHILD_MODULE = fileURLToPath(new URL(`../session/child${EXT}`, import.meta.url));
/** DEV/TEST ONLY (S2-21d): the child with the fake SDK. Not in dist/ (tsconfig.build.json excludes
 * testing/): only a source checkout has it, and config.ts refuses the mode in production. */
export const SCRIPTED_CHILD_MODULE = fileURLToPath(
  new URL(`../testing/smoke-child${EXT}`, import.meta.url),
);

/** Child allowlist unchanged: no DB_* or CRYPTO_* secrets ever reach a child. */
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

/** Scope in argv (two UUIDs), credentials only in the IPC `start`; loader flags are inherited.
 * `scriptedSdkDir` (config, never in production): the fake-SDK child, given only that directory. */
export function forkChild(
  env: Env,
  scriptedSdkDir: string | null = null,
): (account: GatewayAccount) => SessionChild {
  const extra = scriptedSdkDir === null ? {} : { ZALO_SCRIPTED_SDK_DIR: scriptedSdkDir };
  const options = { serialization: 'json', env: { ...childEnv(env), ...extra } } as const;
  const module = scriptedSdkDir === null ? CHILD_MODULE : SCRIPTED_CHILD_MODULE;
  return (account) => fork(module, [account.tenantId, account.channelAccountId], options);
}

/** DEV/TEST ONLY (S2-21d): the allowlist of the fake-SDK mode, `<dir>/allow/<tenantId>` files
 * written by the smoke driver, read at every reconcile. The gateway creates both directories
 * (owned by its user), so the children can create their own control directories. */
export const SCRIPTED_ALLOW_DIR = 'allow';
export function scriptedTenants(dir: string): { has(tenantId: string): boolean } {
  const allow = join(dir, SCRIPTED_ALLOW_DIR);
  mkdirSync(allow, { recursive: true });
  return {
    has: (tenantId) => scopeId.safeParse(tenantId).success && existsSync(join(allow, tenantId)),
  };
}

/** `config`: already parsed from `env` (main.ts), else parsed here; `env` itself only for the child. */
export const RECONCILE_MS = 60_000;

export function createSupervisor(
  env: Env,
  o: Partial<SupervisorDeps> & { db?: GatewayDb; connect?: () => Promise<Redis> } = {},
  config: GatewayConfig = loadGatewayConfig(env),
) {
  const dataDir = config.dataDir;
  const db = config.db ? (o.db ?? createGatewayDb(config.db)) : null;
  const log = o.log ?? createGatewayLogger(config.logLevel);
  const credentials =
    o.credentials ??
    (db
      ? new DbCredentialStore(db, config.crypto!)
      : new DevCredentialStore(dataDir!, fileKeyProvider(config.credentialsKeyFile)));
  let redis: Redis | undefined, qr: QrStore | undefined, commands: CommandSubscriber | undefined;
  let sendServer: SendCommandServer | undefined;
  let profileServer: ProfileServer | undefined;
  let lookupServer: LookupServer | undefined;
  let statuses: StatusStream | undefined; // the supervisor's own statuses for the core (S2-21a)
  let running: string[] = []; // the last listing's running accounts, for a send server built later
  const contactSync = db
    ? new ContactSync({
        db,
        log,
        timers: o.scheduler,
        now: o.wallNow,
        request: (scope) => supervisor.contacts(scope),
        groupHistory: (scope, groupId) => supervisor.groupHistory(scope, groupId),
      })
    : null;
  const requireQr = () => {
    if (!qr) throw new Error('QR_UNAVAILABLE');
    return qr;
  };
  const supervisor = new Supervisor({
    ...o, // each default below is built only when not overridden (no key file read then)
    accounts: db ? [] : (o.accounts ?? config.accounts),
    fork: o.fork ?? forkChild(env, config.scriptedSdkDir),
    credentials,
    clearSession:
      o.clearSession ??
      (db
        ? (s) => db.withTenant(s.tenantId, (q) => q.clearSession!(s.channelAccountId))
        : (s) => (credentials as DevCredentialStore).clear(s)),
    qr:
      o.qr ??
      (db
        ? {
            put: (s, value) => requireQr().put(s, value),
            clear: (s) => requireQr().clear(s),
          }
        : undefined),
    quota: o.quota ?? new DevQuotaStore(dataDir!, resolveSendLimits()), // the children's limits
    status:
      o.status ??
      (db
        ? (account, status) => {
            if (!statuses) throw new Error('STATUS_STREAM_UNAVAILABLE');
            return statuses.write(account, status);
          }
        : undefined),
    onConnected: (s) => {
      void contactSync?.onConnected(s);
      return o.onConnected?.(s);
    },
    onStopped: (s) => {
      contactSync?.onStopped(s);
      return o.onStopped?.(s);
    },
    onInvalidated: (s) => {
      lookupServer?.invalidate(s.channelAccountId);
      o.onInvalidated?.(s);
    },
    log,
  });
  if (!db) return supervisor; // env-account (dev) mode: no Redis command path, so no send server
  const scripted = config.scriptedSdkDir === null ? null : scriptedTenants(config.scriptedSdkDir);
  const scheduler = o.scheduler ?? systemScheduler;
  let timer: unknown = null,
    started = false,
    stopping = false;
  let pending = Promise.resolve();
  let listing = Promise.resolve();
  const reconcile = () => {
    const next = listing.then(async () => {
      try {
        const accounts = await db.listAccounts();
        if (stopping) return;
        if (accounts.length > MAX_ACCOUNTS)
          log.warn(GATEWAY_LOG.reconcile, {
            code: 'ACCOUNTS_OVER_CAPACITY',
            count: accounts.length,
          });
        // Fake-SDK mode (dev/test, S2-21d): only tenants the smoke driver allowlisted run at all,
        // so a real (test) account of the same database is never started with the fake.
        const allowed = scripted ? accounts.filter((a) => scripted.has(a.tenantId)) : accounts;
        const served = allowed.slice(0, MAX_ACCOUNTS);
        await supervisor.reconcile(served);
        running = served.filter((a) => a.desiredState === 'running').map((a) => a.channelAccountId);
        sendServer?.setAccounts(running);
        profileServer?.setAccounts(running);
        lookupServer?.setAccounts(running);
      } catch {
        log.warn(GATEWAY_LOG.reconcile, { code: 'ACCOUNTS_LIST_FAILED' });
        throw new Error('ACCOUNTS_LIST_FAILED');
      }
    });
    listing = next.catch(() => undefined);
    return next;
  };
  const poll = () => {
    pending = reconcile()
      .catch(() => undefined)
      .finally(() => {
        if (!stopping)
          timer = scheduler.setTimeout(() => {
            if (!commands) connecting = subscribe();
            poll();
          }, RECONCILE_MS);
      });
  };
  let connecting = Promise.resolve();
  const subscribe = async () => {
    try {
      redis = await (o.connect?.() ?? connectRedis(config.redis));
      if (stopping) return;
      qr = new QrStore(redis);
      statuses = redisStatusStream(redis, log);
      commands = new CommandSubscriber(redis, supervisor, reconcile, log);
      await commands.start();
      // Portal codes need the tenant DEK (DB credentials). File mode (dev): no consumer, nothing is
      // sent and the core fences the code after its deadline.
      const verify =
        credentials instanceof DbCredentialStore
          ? {
              open: (t: string, b: string, s: Buffer) => credentials.openSealed(t, b, s),
              send: (v: VerificationSend) => supervisor.sendVerification(v),
            }
          : undefined;
      sendServer = new SendCommandServer(redis, supervisor, log, verify ? { verify } : {});
      sendServer.setAccounts(running);
      await sendServer.start();
      profileServer = new ProfileServer(redis, supervisor, log);
      profileServer.setAccounts(running);
      await profileServer.start();
      lookupServer = new LookupServer(redis, supervisor, log);
      lookupServer.setAccounts(running);
      await lookupServer.start();
    } catch {
      log.warn(GATEWAY_LOG.reconcile, { code: 'COMMAND_FAILED' });
      await commands?.close();
      await sendServer?.close();
      await profileServer?.close();
      await lookupServer?.close();
      commands = undefined;
      sendServer = undefined;
      profileServer = undefined;
      lookupServer = undefined;
      qr = undefined;
      statuses = undefined;
      redis?.disconnect();
    }
  };
  let stopped: ReturnType<Supervisor['stop']> | undefined;
  return {
    start() {
      if (!started && !stopping) {
        started = true;
        connecting = subscribe().then(() => {
          if (!stopping) poll();
        });
      }
    },
    stop() {
      return (stopped ??= (async () => {
        stopping = true;
        scheduler.clearTimeout(timer);
        const contactsStopped = contactSync?.stop(); // timers off; a running sync settles below
        await connecting;
        await commands?.close();
        await sendServer?.close(); // no new send reaches a child once the supervisor stops
        await Promise.all([profileServer?.close(), lookupServer?.close()]);
        const result = await supervisor.stop();
        redis?.disconnect();
        await pending;
        await contactsStopped; // its last writes before the pool closes
        await db.close();
        return result;
      })());
    },
    state: supervisor.state.bind(supervisor),
    view: supervisor.view.bind(supervisor),
    send: supervisor.send.bind(supervisor),
    profile: supervisor.profile.bind(supervisor),
    contacts: supervisor.contacts.bind(supervisor),
  };
}
