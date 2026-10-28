// The only way the API reaches tenant data (CLAUDE.md invariant 1, tenant-data skill):
//
//   await withTenant(tenantId, async (tx) => tx.select().from(branches));
//
// withTenant validates the tenant id, checks out one spa_app connection, runs BEGIN, sets
// app.tenant_id transaction-locally (set_config(..., true), never a session-level SET) and runs fn
// with a Drizzle handle bound to that connection only. The RLS policies read app.tenant_id, so every
// query in fn sees only that tenant; the setting disappears at COMMIT/ROLLBACK. The pool and any
// root Drizzle database stay private: no code path queries tenant tables without a tenant
// (ESLint enforces the import boundary). There are two tenant-free calls. ping() (GET /readyz) runs
// only the constant PING_SQL (`SELECT 1`: no table, no parameters, pinned by a test) on its own
// short-lived spa_app connection, takes no SQL from its caller and sets no tenant context, so it
// reaches no tenant data. lookupTenantByHost() (S0-09) runs only the constant
// LOOKUP_TENANT_SQL calling public.lookup_tenant($1), the SECURITY DEFINER function that is
// spa_app's only access to the global routing table tenant_domains (owner decision 22/10, option a).
// It returns a tenant UUID or null, reads no tenant business table and runs on its own tiny pool.
// The Super Admin helpers withPlatform / withPlatformTenant (S1-03, CLAUDE.md invariant 1
// exception 3) run the same transaction as spa_platform on a private lazy pool; ESLint lets only
// apps/api/src/modules/platform (the dev seed through it) and tests import them; nothing re-exports them.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { API_CONFIG, type ApiConfig, type ApiDatabaseConfig } from '../config/config.module.js';
import { entityKind, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from '../../db/schema/index.js';
import {
  loadAppDatabaseConfig,
  loadPlatformDatabaseConfig,
  type PlatformDatabaseConfig,
} from '../config/database.js';
import { tenantIdSchema } from './internal.js';
import { type AppLogger, createLogger, LOG } from '@spamkt/logger';
import { LOGGER } from '../logger/http-logging.js';

/**
 * Query handle given to withTenant's callback, valid only until withTenant settles. The callback
 * already runs in a transaction; nested transactions are not offered.
 */
export type Tx = Omit<NodePgDatabase<typeof schema>, 'transaction' | '$client'>;

const MESSAGES = {
  TENANT_ID_INVALID: 'withTenant requires a tenant id in UUID format',
  TX_NESTED: 'withTenant cannot be nested and tx has no transaction(): use the outer tx',
  TX_SETTLED: 'this tx belongs to a withTenant call that has already finished',
  TX_ABORTED: 'the transaction was aborted by an earlier SQL error and has been rolled back',
  TX_TAMPERED: 'the callback ended the transaction or changed its tenant; rolled back',
  TENANT_CONTEXT_LEAKED: 'a session-level tenant context was found; the connection was discarded',
  DB_CLOSED: 'the database pool has been closed',
  DB_CONFIG_CONFLICT: 'openDatabase got another configuration while the pools are open',
  HOST_INVALID: 'lookupTenantByHost requires a canonical hostname',
  HOST_LOOKUP_FAILED: 'the tenant domain lookup failed',
  HOST_LOOKUP_BUSY: 'too many tenant domain lookups are pending',
} as const;

/** Stable `code` for the API error mapping (S0-04). Messages never include SQL or parameters. */
export class DbAccessError extends Error {
  override readonly name = 'DbAccessError';
  /** `helper` names the entry point in the message (withTenant unless a platform helper). */
  constructor(
    readonly code: keyof typeof MESSAGES,
    helper: Helper = 'withTenant',
  ) {
    super(MESSAGES[code].replace('withTenant', helper));
  }
}

/** spa_app pool settings (no credentials). Timeouts bound every connection, query and transaction.
 * The size is not here: it is DB_POOL_MAX (ApiDatabaseConfig.poolMax), read with poolMax(). */
export const POOL_SETTINGS = {
  application_name: 'spamkt-api',
  connectionTimeoutMillis: 5_000, // fail instead of waiting forever for a free connection
  idleTimeoutMillis: 30_000,
  keepAlive: true,
  // Server side, sent at connect time (not tenant context).
  statement_timeout: 15_000,
  idle_in_transaction_session_timeout: 30_000,
  // Client side, for a server or network that stops answering.
  query_timeout: 20_000,
} as const;

// Shared with outbox-relay.ts through a leaf module (no import cycle); public from here.
export { sqlStateOf, tenantIdSchema } from './internal.js';

/**
 * First key (int4 namespace) of every transaction-scoped advisory lock the app takes, used as
 * pg_advisory_xact_lock(namespace, key). One entry per lock purpose, so locks cannot collide.
 */
export const ADVISORY_LOCK_NAMESPACE = {
  /** Serializes DEK version appends of one tenant (platform/crypto/tenant-key.repository.ts). */
  TENANT_KEY_VERSION: 0x54_4b_56_31, // 'TKV1'
  /** Serializes system-role seeding of one tenant (modules/rbac/seed-system-roles.ts). */
  SYSTEM_ROLES: 0x53_52_4c_31, // 'SRL1'
} as const;

type Helper = 'withTenant' | 'withPlatform' | 'withPlatformTenant';
interface TxState {
  settled: boolean;
  helper: Helper;
}
// Set while a callback runs, so a nested withTenant fails fast instead of waiting for a second
// pooled connection (which deadlocks once the pool is exhausted).
const activeTx = new AsyncLocalStorage<TxState>();

let pool: pg.Pool | undefined;
let closed = false;
/** Start time (performance.now()) of each withTenant acquire still waiting for a connection of a
 * pool, oldest first: ping() reads its own pool's to tell saturation (one request waiting the whole
 * deadline) apart from a queue that keeps refilling but is served quickly. Per pool (#62): waiters
 * of a pool closed meanwhile never count against the next one. */
const pendingAcquires = new WeakMap<pg.Pool, Set<{ since: number }>>();
let dbLogger: AppLogger | undefined; // from openDatabase until closeDatabase
/** The validated spa_app settings (openDatabase); unset, scripts and tests read DB_* themselves
 * through the same parser and defaults (loadAppDatabaseConfig). */
let dbConfig: ApiDatabaseConfig | undefined;

const logger = () => dbLogger ?? createLogger('error', process.stderr);

function onIdleError(error: Error & { code?: unknown }): void {
  logger().error(LOG.dbIdleError, {
    code: typeof error.code === 'string' ? error.code : undefined,
  });
}

/** Where and as whom to connect (named fields only), and the size of withTenant's pool. */
function connection() {
  const { host, port, database, user, password, poolMax } = dbConfig ?? loadAppDatabaseConfig();
  return { location: { host, port, database, user, password }, poolMax };
}

const waitersOf = (p: pg.Pool) => {
  let waiters = pendingAcquires.get(p);
  if (!waiters) pendingAcquires.set(p, (waiters = new Set()));
  return waiters;
};

/** The size of withTenant's pool: the open pool's, else the one it will be created with. */
export function poolMax(): number {
  return pool?.options.max ?? connection().poolMax;
}

// Lazy: importing this module neither reads DB_* nor connects, so DB-free code and tests still run.
function getPool(): pg.Pool {
  if (closed) throw new DbAccessError('DB_CLOSED');
  if (!pool) {
    const { location, poolMax } = connection();
    pool = new pg.Pool({ ...location, ...POOL_SETTINGS, max: poolMax });
    // An idle client can fail (e.g. Postgres restarts). Without a listener the 'error' event would
    // crash the process; pg already drops that client from the pool. Only the SQLSTATE is logged.
    // Read when the error happens: the app logger, else (scripts, tests) a stderr one.
    pool.on('error', onIdleError);
  }
  return pool;
}

// Wraps the Drizzle handle and every Drizzle object or plain object reachable from it, as a member
// or a return value (query builders, subqueries, tx.query.<table>, tx.with(...), tx._.session):
// once the transaction settles any use throws DbAccessError TX_SETTLED before a query is built or
// sent, so no DrizzleQueryError (which carries SQL and parameters) is produced. transaction() is
// refused. Promises, arrays and rows are left alone (results stay usable after settling).
function guard<T>(value: T, state: TxState): T {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return value;
  const proto: unknown = Object.getPrototypeOf(value);
  const isEntity =
    (value as unknown as { constructor?: Record<symbol, unknown> }).constructor?.[entityKind] !==
    undefined;
  if (!isEntity && proto !== Object.prototype && proto !== null) return value;
  return new Proxy(value as object, {
    get(target, key) {
      if (state.settled) throw new DbAccessError('TX_SETTLED', state.helper);
      if (key === 'transaction') {
        return () => {
          throw new DbAccessError('TX_NESTED', state.helper);
        };
      }
      const member: unknown = Reflect.get(target, key, target);
      // A non-configurable own property must be returned as is (Proxy invariant).
      const own = Reflect.getOwnPropertyDescriptor(target, key);
      if (typeof key !== 'string' || key === 'constructor' || own?.configurable === false) {
        return member;
      }
      if (typeof member !== 'function') return guard(member, state);
      return (...args: unknown[]) => guard(member.apply(target, args), state);
    },
  }) as T;
}

/** The session's tenant once a transaction has ended: anything but empty is a leaked context. */
const SESSION_TENANT_SQL = "SELECT current_setting('app.tenant_id', true) AS tenant";
type TenantRow = { tenant?: string | null };
type Rows = [pg.QueryResult<TenantRow>, pg.QueryResult<TenantRow>];

/** Logged (`code` only) whenever a connection carrying a session-level tenant is destroyed. */
const reportLeak = () => {
  logger().error(LOG.dbTenantContextLeaked, { code: 'TENANT_CONTEXT_LEAKED' });
  return new DbAccessError('TENANT_CONTEXT_LEAKED');
};

async function acquire(p: pg.Pool): Promise<pg.PoolClient> {
  const waiters = waitersOf(p);
  const waiting = { since: performance.now() };
  waiters.add(waiting);
  try {
    return await p.connect();
  } finally {
    waiters.delete(waiting);
  }
}

/**
 * Runs fn in a transaction scoped to one tenant and returns its result after COMMIT.
 * Rejects with DbAccessError:
 *   TENANT_ID_INVALID, TX_NESTED, DB_CLOSED  before any database access;
 *   TENANT_CONTEXT_LEAKED  the pooled connection arrived with a session-level app.tenant_id
 *                (destroyed; fn never ran), or another tenant's session-level app.tenant_id was
 *                found after COMMIT (fn's work IS committed and may include that tenant's rows);
 *   TX_ABORTED   fn swallowed a SQL error, so Postgres can only roll back;
 *   TX_TAMPERED  at the end of fn, the transaction is not the one BEGIN opened (raw COMMIT/ROLLBACK)
 *                or app.tenant_id is not this tenant. A switch away and back inside fn is not
 *                detectable here.
 * If fn or a query throws, the transaction is rolled back and the original error propagates.
 * Whatever the outcome, a connection whose session keeps an app.tenant_id after the transaction
 * (fn set one with set_config(..., false)) or whose state is unknown (ROLLBACK failed, the backend
 * died, TX_TAMPERED) is destroyed, never returned to the pool. A leak of this same tenant found
 * after a successful COMMIT does not fail the call (logged instead, #26): the tenant was checked
 * just before COMMIT and stayed the same, so an error would only invite a duplicating retry.
 */
export async function withTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const parsed = tenantIdSchema.safeParse(tenantId);
  if (!parsed.success) throw new DbAccessError('TENANT_ID_INVALID');
  assertOutsideTx();
  return runTransaction(await acquire(getPool()), parsed.data, fn, 'withTenant');
}

/**
 * The transaction of withTenant, withPlatform and withPlatformTenant on `client`, released (or
 * destroyed) here: every guarantee documented on withTenant. `tenant` is set transaction-locally.
 * null (withPlatform) sets none and is stricter: its own pool's sessions never held a tenant, so
 * app.tenant_id must read NULL at BEGIN, before COMMIT and after the transaction. A set-then-reset
 * ('' at the end) is TX_TAMPERED, and any other value destroys the connection. Only exception: the
 * '' the RBAC revision bump (migration 0021) leaves with its app.rbac_bump_restored marker commits,
 * and that connection is then destroyed instead of being reused.
 */
async function runTransaction<T>(
  client: pg.PoolClient,
  tenant: string | null,
  fn: (tx: Tx) => Promise<T>,
  helper: Helper,
): Promise<T> {
  // withPlatform: the setting must never have existed in this session (NULL, not even '').
  const dirty = (value: string | null | undefined) =>
    tenant === null ? value !== null && value !== undefined : Boolean(value);
  // pg-pool removes its listener while a client is checked out; a backend that dies mid-transaction
  // would otherwise emit an unhandled 'error'. Any such error also means: destroy, do not reuse.
  let broken: Error | undefined;
  const onError = (error: Error) => {
    broken ??= error;
  };
  client.on('error', onError);
  const state: TxState = { settled: false, helper };
  // Last line of defence below the guarded handle: the client refuses queries after settling.
  const guardedClient = {
    query: (...args: Parameters<pg.PoolClient['query']>) => {
      if (state.settled) throw new DbAccessError('TX_SETTLED', helper);
      return (client.query as (...a: unknown[]) => unknown)(...args);
    },
  };
  // A random marker, transaction-local like the tenant: still present before COMMIT only if this
  // is the transaction BEGIN opened.
  const marker = randomUUID();
  try {
    await client.query('BEGIN');
    // Parameterized, never interpolated. Also checks the connection arrived without a tenant.
    const begun =
      tenant === null
        ? await client.query<TenantRow>(
            `SELECT current_setting('app.tenant_id', true) AS tenant,
                    set_config('app.tx_marker', $1, true)`,
            [marker],
          )
        : await client.query<TenantRow>(
            `SELECT current_setting('app.tenant_id', true) AS tenant,
                    set_config('app.tenant_id', $1, true), set_config('app.tx_marker', $2, true)`,
            [tenant, marker],
          );
    if (dirty(begun.rows[0]?.tenant)) throw reportLeak();
    const tx = guard(drizzle({ client: guardedClient as unknown as pg.PoolClient, schema }), state);
    let result: T;
    try {
      result = await activeTx.run(state, () => fn(tx));
    } finally {
      state.settled = true;
    }
    const check = await client
      .query(
        `SELECT current_setting('app.tenant_id', true) AS tenant,
                current_setting('app.tx_marker', true) AS marker,
                current_setting('app.rbac_bump_restored', true) AS restored`,
      )
      .catch((error: { code?: string }) => {
        throw error.code === '25P02' ? new DbAccessError('TX_ABORTED') : error;
      });
    const now = check.rows[0] as
      { tenant?: string | null; marker?: string; restored?: string | null } | undefined;
    // Exactly the value set at BEGIN: the tenant, or for withPlatform NULL (never set; '' means it
    // was set and reset inside fn, possibly after writing that tenant's rows). One exception for
    // withPlatform: the RBAC revision bump (migration 0021, a definer such as provision_tenant
    // changing RBAC rows) sets the tenant and restores it, and PostgreSQL cannot undefine a
    // placeholder, so it leaves '' plus its transaction-local app.rbac_bump_restored marker.
    const bumpRestored = tenant === null && now?.tenant === '' && now.restored === 'true';
    if (((now?.tenant ?? null) !== tenant && !bumpRestored) || now?.marker !== marker) {
      throw new DbAccessError('TX_TAMPERED');
    }
    // One round trip: COMMIT, then the session's own tenant, checked whatever COMMIT did.
    const [commit, after] = (await client.query(
      `COMMIT; ${SESSION_TENANT_SQL}`,
    )) as unknown as Rows;
    const leaked = after.rows[0]?.tenant;
    if (bumpRestored && leaked === '') {
      // The bump's '' placeholder outlives the transaction (it grants nothing), but withPlatform's
      // sessions must read NULL at BEGIN: committed, and this connection is not reused.
      broken ??= new Error(
        'withPlatform: app.tenant_id placeholder left by the RBAC revision bump',
      );
    } else if (dirty(leaked)) {
      broken = reportLeak();
      // Another tenant (or any, for withPlatform): fn switched away and back, so its committed
      // work may include that tenant's rows. Never reported as a success.
      if (tenant === null || leaked!.toLowerCase() !== tenant.toLowerCase()) throw broken;
    }
    if (commit.command !== 'COMMIT') throw new DbAccessError('TX_ABORTED');
    return result;
  } catch (error) {
    state.settled = true;
    // After TX_TAMPERED or a leak the session state is unknown: never reuse that connection.
    const code = error instanceof DbAccessError ? error.code : undefined;
    if (code === 'TX_TAMPERED' || code === 'TENANT_CONTEXT_LEAKED') broken ??= error as Error;
    // Harmless no-op if the transaction already ended. fn may have committed and set a
    // session-level tenant before throwing: checked here too. If ROLLBACK itself fails the
    // connection is unusable. Either way: keep the original error and destroy the client.
    await (client.query(`ROLLBACK; ${SESSION_TENANT_SQL}`) as unknown as Promise<Rows>).then(
      ([, after]) => {
        if (dirty(after.rows[0]?.tenant)) broken ??= reportLeak();
      },
      (rollbackError: Error) => {
        broken ??= rollbackError;
      },
    );
    throw error;
  } finally {
    client.removeListener('error', onError);
    client.release(broken); // an error destroys the client instead of returning it to the pool
  }
}

/** Pool settings of withPlatform / withPlatformTenant (spa_platform, S1-03): small, own name. */
export const PLATFORM_POOL_SETTINGS = {
  ...POOL_SETTINGS,
  application_name: 'spamkt-api-platform',
  max: 2,
} as const;
/** One pool per helper: withPlatform's sessions never see a withPlatformTenant tenant, so the
 * strict NULL check of runTransaction holds for every healthy connection. */
const platformPools = new Map<'free' | 'tenant', pg.Pool>();
/** The api's validated spa_platform settings (openDatabase); unset, scripts and tests read
 * DB_PLATFORM_* through the same parser, at the spa_app location. */
let platformConfig: PlatformDatabaseConfig | undefined;

// Lazy like getPool: the worker, generation and DB-free paths never need DB_PLATFORM_*. Always at
// spa_app's validated location (same server and database). Private: no pool or client is exported.
function getPlatformPool(kind: 'free' | 'tenant'): pg.Pool {
  if (closed) throw new DbAccessError('DB_CLOSED');
  let p = platformPools.get(kind);
  if (!p) {
    const { location } = connection();
    const c = platformConfig ?? loadPlatformDatabaseConfig(location);
    p = new pg.Pool({
      host: location.host,
      port: location.port,
      database: location.database,
      user: c.user,
      password: c.password,
      ...PLATFORM_POOL_SETTINGS,
    });
    p.on('error', onIdleError);
    platformPools.set(kind, p);
  }
  return p;
}

/**
 * Super Admin access without a tenant (CLAUDE.md invariant 1 exception 3), as spa_platform: a
 * transaction with NO app.tenant_id, so every tenant table's policy fails closed; only what
 * spa_platform is granted without RLS (tenant_domains) works. Lint restricts the import to
 * apps/api/src/modules/platform and tests. Same guarantees and DbAccessError
 * codes as withTenant (nesting, swallowed errors, tampering, leaked contexts, settled tx).
 */
export async function withPlatform<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  assertOutsideTx('withPlatform');
  return runTransaction(await acquire(getPlatformPool('free')), null, fn, 'withPlatform');
}

/**
 * spa_platform scoped to ONE target tenant: app.tenant_id set transaction-locally, as withTenant
 * does, so its writes pass the ordinary tenant policy (WITH CHECK) for that tenant only. Its grants
 * are the bootstrap ones (migration 0008), not spa_app's: same import restriction as withPlatform.
 */
export async function withPlatformTenant<T>(
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const parsed = tenantIdSchema.safeParse(tenantId);
  if (!parsed.success) throw new DbAccessError('TENANT_ID_INVALID', 'withPlatformTenant');
  assertOutsideTx('withPlatformTenant');
  const client = await acquire(getPlatformPool('tenant'));
  return runTransaction(client, parsed.data, fn, 'withPlatformTenant');
}

/** Aborts tx's transaction (fixed P0001, no input): a caller swallowing the writer's error still
 * cannot commit (TX_ABORTED). For AuditWriter and enqueue refusing input. Never throws. */
export async function abortTransaction(tx: Tx): Promise<void> {
  try {
    await tx.execute(
      sql.raw(`DO $$ BEGIN RAISE EXCEPTION 'request invalid' USING ERRCODE = 'P0001'; END $$`),
    );
  } catch {
    // Expected (P0001), TX_SETTLED, or the transaction was already aborted.
  }
}

/**
 * The only SQL ping() runs: a fixed constant, never built from input, with no parameters and no
 * table. ping() accepts no SQL, so it cannot become a query path for anything else.
 */
export const PING_SQL = 'SELECT 1';
/** application_name of ping()'s own connection (visible in pg_stat_activity). */
export const PING_APPLICATION_NAME = 'spamkt-api-readyz';
/** How often ping() rechecks while a withTenant acquire older than the check is still waiting. */
export const PING_SAMPLE_MS = 100;

/**
 * Readiness check (GET /readyz). The only tenant-free entry point here, and safe as such
 * (invariant 1): no tenant context, no table, fixed SQL. PING_SQL runs on a short-lived connection
 * of its own, opened with the pool's own connection options (spa_app, exactly what withTenant
 * uses), never a pooled one, so ping takes no slot from withTenant's pool and never queues in it.
 * Saturation (owner decision 2(a)) is one single withTenant acquire waiting for a connection for
 * the whole `timeoutMs`: ping waits (rechecking every PING_SAMPLE_MS) only for acquires already
 * waiting when it started, so a queue that keeps refilling but is served quickly stays ready.
 * Resolves once Postgres answered and no such acquire is left, within `timeoutMs`; rejects
 * otherwise (DB_CLOSED, connect or query error, saturation, the deadline, or `signal` aborting).
 * Its connection never outlives the call: `finally` destroys the socket.
 */
export async function ping(timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const p = getPool(); // DB_CLOSED check; creating the pool opens no connection
  const started = performance.now();
  const stop = new AbortController(); // the deadline, the caller's signal, or ping settling
  const abort = () => stop.abort();
  let timer: NodeJS.Timeout | undefined;
  let socket: Socket | undefined;
  try {
    // Armed inside try: a setup step that throws below still clears the timer and the listener.
    timer = setTimeout(abort, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    if (stop.signal.aborted) throw new Error('database ping aborted');
    const ended = new Promise<never>((_, reject) => {
      stop.signal.addEventListener('abort', () => reject(new Error('database ping failed')));
    });
    ended.catch(() => undefined);
    const client = new pg.Client({
      ...p.options, // the pool's own connection options: spa_app, the same server
      password: p.options.password, // pg-pool keeps it non-enumerable, so the spread drops it
      application_name: PING_APPLICATION_NAME,
      connectionTimeoutMillis: timeoutMs,
      statement_timeout: timeoutMs,
      query_timeout: timeoutMs,
      stream: () => (socket = new Socket()),
    });
    client.on('error', () => undefined); // a dying backend must not crash us; ping rejects
    const probe = async () => {
      await client.connect();
      await client.query(PING_SQL);
      await client.end(); // a clean goodbye, so Postgres logs no aborted connection
    };
    // A Set iterates in insertion order, so its first entry is the oldest waiting acquire.
    const olderWaiter = () => {
      const oldest = waitersOf(p).values().next().value;
      return oldest !== undefined && oldest.since <= started;
    };
    const unsaturated = async () => {
      while (olderWaiter()) await sleep(PING_SAMPLE_MS, undefined, { signal: stop.signal });
    };
    await Promise.race([Promise.all([probe(), unsaturated()]), ended]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    stop.abort(); // ends the sampler
    socket?.destroy();
  }
}

/** Throws DbAccessError TX_NESTED inside a live withTenant callback (no nested tenant access). */
export function assertOutsideTx(helper: Helper = 'withTenant'): void {
  const outer = activeTx.getStore();
  if (outer && !outer.settled) throw new DbAccessError('TX_NESTED', helper);
}

/**
 * The only SQL lookupTenantByHost() runs: a fixed constant calling the SECURITY DEFINER function of
 * migration 0007 with the hostname as its single bound parameter, never interpolated.
 */
export const LOOKUP_TENANT_SQL = 'SELECT public.lookup_tenant($1::text) AS tenant_id';
/** Deadline of one lookup, acquire and query together (the request path waits on it). */
export const LOOKUP_TENANT_TIMEOUT_MS = 2_000;
/**
 * lookupTenantByHost's own tiny spa_app pool, separate from withTenant's: a saturated withTenant
 * pool never delays a lookup, and lookups never take a withTenant slot, so ping()'s saturation
 * check (pendingAcquires) needs no view of them. Every wait inside is bounded by the deadline too,
 * so a lookup abandoned at the deadline frees its connection soon after.
 */
export const LOOKUP_POOL_SETTINGS = {
  application_name: 'spamkt-api-host-lookup',
  max: 2,
  connectionTimeoutMillis: LOOKUP_TENANT_TIMEOUT_MS,
  idleTimeoutMillis: 30_000,
  keepAlive: true,
  statement_timeout: LOOKUP_TENANT_TIMEOUT_MS,
  query_timeout: LOOKUP_TENANT_TIMEOUT_MS,
} as const;
/** The priority lane (refreshes of known hostnames): its own 1-connection pool, so lookups of
 * unknown hostnames queued on the pool above never delay it. */
export const PRIORITY_LOOKUP_POOL_SETTINGS = {
  ...LOOKUP_POOL_SETTINGS,
  application_name: 'spamkt-api-host-lookup-priority',
  max: 1,
} as const;
const lookupPools = new Map<boolean, pg.Pool>();

/**
 * Tenant id registered for `host` in tenant_domains, or null when none is. `host` must already be
 * canonical (schema.isCanonicalHostname, the CHECK of tenant_domains); anything else rejects with
 * DbAccessError HOST_INVALID before any database access, so a caller that forgot to normalize
 * fails loudly instead of missing silently. Normalizing a raw Host header is S0-09b's job.
 *
 * Runs LOOKUP_TENANT_SQL on the LOOKUP_POOL_SETTINGS pool (PRIORITY_LOOKUP_POOL_SETTINGS with
 * `priority`), outside any transaction and without app.tenant_id: it neither reads nor changes a
 * tenant context (a failed connection is destroyed).
 * Refused inside a withTenant callback (TX_NESTED), like a nested withTenant.
 * Rejects with DbAccessError only: HOST_INVALID, TX_NESTED, DB_CLOSED, or HOST_LOOKUP_FAILED for any
 * configuration, database, deadline or unexpected-result error (fixed message: no SQL, hostname or
 * driver detail).
 */
export async function lookupTenantByHost(
  host: string,
  { priority = false }: { priority?: boolean } = {},
): Promise<string | null> {
  if (!schema.isCanonicalHostname(host)) throw new DbAccessError('HOST_INVALID');
  assertOutsideTx();
  if (closed) throw new DbAccessError('DB_CLOSED');
  let timer: NodeJS.Timeout | undefined;
  let tenantId: unknown;
  try {
    // Inside try: an invalid DB_* configuration is a lookup failure too.
    let lookupPool = lookupPools.get(priority);
    if (!lookupPool) {
      const settings = priority ? PRIORITY_LOOKUP_POOL_SETTINGS : LOOKUP_POOL_SETTINGS;
      lookupPool = new pg.Pool({ ...connection().location, ...settings });
      lookupPool.on('error', onIdleError);
      lookupPools.set(priority, lookupPool);
    }
    const lookup = lookupPool.query<{ tenant_id: unknown }>(LOOKUP_TENANT_SQL, [host]);
    lookup.catch(() => undefined); // still settles (bounded by the pool settings) after a deadline
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('lookup deadline')), LOOKUP_TENANT_TIMEOUT_MS);
    });
    const result = await Promise.race([lookup, deadline]);
    if (result.rows.length !== 1) throw new Error('unexpected lookup result');
    tenantId = result.rows[0]!.tenant_id;
  } catch {
    throw new DbAccessError('HOST_LOOKUP_FAILED');
  } finally {
    clearTimeout(timer);
  }
  if (tenantId === null) return null;
  const parsed = tenantIdSchema.safeParse(tenantId);
  if (!parsed.success) throw new DbAccessError('HOST_LOOKUP_FAILED');
  return parsed.data;
}

/** The settings a configuration connects with (undefined: DB_* through the same parser). */
function settingsOf(
  config?: ApiDatabaseConfig,
  platform?: PlatformDatabaseConfig,
): string | undefined {
  try {
    const c = config ?? loadAppDatabaseConfig();
    const secret = typeof c.password === 'function' ? c.password() : c.password;
    const p = platform && [platform.user, platform.password()];
    return JSON.stringify([c.host, c.port, c.database, c.user, c.poolMax, secret, p]);
  } catch {
    return undefined; // an invalid environment never matches
  }
}

/**
 * Allows withTenant again after closeDatabase (a new pool is created lazily). `database` is the
 * validated configuration (ApiConfig.database, as DatabaseLifecycle passes it); without it, the
 * pools read DB_* through loadAppDatabaseConfig (scripts, tests): the same parser and defaults.
 * `platform` (ApiConfig.platformDatabase, api only) is spa_platform's, at the same location; without
 * it the platform helpers read DB_PLATFORM_* lazily (tests). Throws DB_CONFIG_CONFLICT if pools are
 * open with another configuration (closeDatabase first).
 */
export function openDatabase(
  logger?: AppLogger,
  database?: ApiDatabaseConfig,
  platform?: PlatformDatabaseConfig,
): void {
  // The pools never connect with different settings: change them only after closeDatabase.
  const open = !closed && (pool !== undefined || lookupPools.size > 0 || platformPools.size > 0);
  if (open && (settingsOf(database, platform) ?? '') !== settingsOf(dbConfig, platformConfig)) {
    throw new DbAccessError('DB_CONFIG_CONFLICT');
  }
  closed = false;
  dbLogger = logger;
  dbConfig = database;
  platformConfig = platform;
}

/** Ends the pools; withTenant and the platform helpers reject with DB_CLOSED until openDatabase
 * (idempotent). */
export async function closeDatabase(): Promise<void> {
  closed = true;
  dbLogger = undefined;
  dbConfig = undefined;
  platformConfig = undefined;
  const current = [pool, ...platformPools.values(), ...lookupPools.values()];
  pool = undefined;
  platformPools.clear();
  lookupPools.clear();
  await Promise.all(current.map((p) => p?.end()));
}

/** Registered in AppModule: the pool lives with the Nest app (init opens, app.close() ends it). */
@Injectable()
export class DatabaseLifecycle implements OnModuleInit, OnApplicationShutdown {
  constructor(
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  onModuleInit(): void {
    openDatabase(this.logger, this.config.database, this.config.platformDatabase);
  }

  async onApplicationShutdown(): Promise<void> {
    await closeDatabase();
  }
}

// The outbox relay (spa_relay, S0-08a2): lifecycle and one bounded batch operation, no pool or SQL.
export {
  closeOutboxRelay,
  type OutboxEvent,
  OutboxRelayError,
  openOutboxRelay,
  RELAY_BATCH_MAX,
  RELAY_POOL_SETTINGS,
  RELAY_PUBLISH_TIMEOUT_MS,
  readRelayEvents,
  relayBatch,
  type RelayBatchResult,
  type RelayPublisher,
  type RelayPublishResult,
} from './outbox-relay.js';
