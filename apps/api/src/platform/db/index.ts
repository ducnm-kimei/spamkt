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
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { entityKind, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from '../../db/schema/index.js';
import { loadAppDatabaseConfig } from '../config/database.js';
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
  HOST_INVALID: 'lookupTenantByHost requires a canonical hostname',
  HOST_LOOKUP_FAILED: 'the tenant domain lookup failed',
  HOST_LOOKUP_BUSY: 'too many tenant domain lookups are pending',
} as const;

/** Stable `code` for the API error mapping (S0-04). Messages never include SQL or parameters. */
export class DbAccessError extends Error {
  override readonly name = 'DbAccessError';
  constructor(readonly code: keyof typeof MESSAGES) {
    super(MESSAGES[code]);
  }
}

/** spa_app pool settings (no credentials). Timeouts bound every connection, query and transaction. */
export const POOL_SETTINGS = {
  application_name: 'spamkt-api',
  max: 10,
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
} as const;

interface TxState {
  settled: boolean;
}
// Set while a callback runs, so a nested withTenant fails fast instead of waiting for a second
// pooled connection (which deadlocks once the pool is exhausted).
const activeTx = new AsyncLocalStorage<TxState>();

let pool: pg.Pool | undefined;
let closed = false;
/** Start time (performance.now()) of each withTenant acquire still waiting for a pool connection,
 * oldest first: ping() reads it to tell saturation (one request waiting the whole deadline) apart
 * from a queue that keeps refilling but is served quickly. */
const pendingAcquires = new Set<{ since: number }>();
let dbLogger: AppLogger | undefined; // from openDatabase until closeDatabase

function onIdleError(error: Error & { code?: unknown }): void {
  const logger = dbLogger ?? createLogger('error', process.stderr);
  logger.error(LOG.dbIdleError, { code: typeof error.code === 'string' ? error.code : undefined });
}

// Lazy: importing this module neither reads DB_* nor connects, so DB-free code and tests still run.
function getPool(): pg.Pool {
  if (closed) throw new DbAccessError('DB_CLOSED');
  if (!pool) {
    pool = new pg.Pool({ ...loadAppDatabaseConfig(), ...POOL_SETTINGS });
    // An idle client can fail (e.g. Postgres restarts). Without a listener the 'error' event would
    // crash the process; pg already drops that client from the pool. Only the SQLSTATE is logged.
    // Read when the error happens: the app logger, else (scripts, tests) a stderr one.
    pool.on('error', onIdleError);
  }
  return pool;
}

// Wraps the Drizzle handle and every Drizzle object it returns (query builders, subqueries): once
// the transaction settles any use throws DbAccessError TX_SETTLED before a query is built or sent,
// so no DrizzleQueryError (which carries SQL and parameters) is produced. transaction() is refused.
function guard<T>(value: T, state: TxState): T {
  const isEntity =
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    (value as unknown as { constructor?: Record<symbol, unknown> }).constructor?.[entityKind] !==
      undefined;
  if (!isEntity) return value;
  return new Proxy(value as object, {
    get(target, key) {
      if (state.settled) throw new DbAccessError('TX_SETTLED');
      if (key === 'transaction') {
        return () => {
          throw new DbAccessError('TX_NESTED');
        };
      }
      const member: unknown = Reflect.get(target, key, target);
      if (typeof member !== 'function' || typeof key !== 'string' || key === 'constructor') {
        return member;
      }
      return (...args: unknown[]) => guard(member.apply(target, args), state);
    },
  }) as T;
}

const assertNoSessionTenant = (row: { tenant?: string | null } | undefined) => {
  if (row?.tenant) throw new DbAccessError('TENANT_CONTEXT_LEAKED');
};

/**
 * Runs fn in a transaction scoped to one tenant and returns its result after COMMIT.
 * Rejects with DbAccessError:
 *   TENANT_ID_INVALID, TX_NESTED, DB_CLOSED  before any database access;
 *   TX_ABORTED   fn swallowed a SQL error, so Postgres can only roll back;
 *   TX_TAMPERED  fn ended the transaction (raw COMMIT/ROLLBACK) or switched app.tenant_id;
 *   TENANT_CONTEXT_LEAKED  a session-level app.tenant_id survived the transaction (the connection is
 *                discarded; any work fn did is already committed when this is raised after COMMIT).
 * If fn or a query throws, the transaction is rolled back and the original error propagates.
 */
export async function withTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const parsed = tenantIdSchema.safeParse(tenantId);
  if (!parsed.success) throw new DbAccessError('TENANT_ID_INVALID');
  assertOutsideTx();

  const p = getPool();
  const acquire = { since: performance.now() };
  pendingAcquires.add(acquire);
  let client: pg.PoolClient;
  try {
    client = await p.connect();
  } finally {
    pendingAcquires.delete(acquire);
  }
  // pg-pool removes its listener while a client is checked out; a backend that dies mid-transaction
  // would otherwise emit an unhandled 'error'. Any such error also means: destroy, do not reuse.
  let broken: Error | undefined;
  const onError = (error: Error) => {
    broken ??= error;
  };
  client.on('error', onError);
  const state: TxState = { settled: false };
  // Last line of defence below the guarded handle: the client refuses queries after settling.
  const guardedClient = {
    query: (...args: Parameters<pg.PoolClient['query']>) => {
      if (state.settled) throw new DbAccessError('TX_SETTLED');
      return (client.query as (...a: unknown[]) => unknown)(...args);
    },
  };
  // A random marker, transaction-local like the tenant: still present before COMMIT only if this
  // is the transaction BEGIN opened.
  const marker = randomUUID();
  try {
    await client.query('BEGIN');
    // Parameterized, never interpolated. Also checks the connection arrived without a tenant.
    const begun = await client.query(
      `SELECT current_setting('app.tenant_id', true) AS tenant,
              set_config('app.tenant_id', $1, true), set_config('app.tx_marker', $2, true)`,
      [parsed.data, marker],
    );
    assertNoSessionTenant(begun.rows[0]);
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
                current_setting('app.tx_marker', true) AS marker`,
      )
      .catch((error: { code?: string }) => {
        throw error.code === '25P02' ? new DbAccessError('TX_ABORTED') : error;
      });
    const now = check.rows[0] as { tenant?: string; marker?: string } | undefined;
    if (now?.tenant !== parsed.data || now.marker !== marker) {
      throw new DbAccessError('TX_TAMPERED');
    }
    // One round trip: COMMIT, then prove no session-level tenant outlives it.
    const [commit, after] = (await client.query(
      "COMMIT; SELECT current_setting('app.tenant_id', true) AS tenant",
    )) as unknown as [pg.QueryResult, pg.QueryResult];
    if (commit.command !== 'COMMIT') throw new DbAccessError('TX_ABORTED');
    assertNoSessionTenant(after.rows[0]);
    return result;
  } catch (error) {
    state.settled = true;
    // After TX_TAMPERED or a leak the session state is unknown: never reuse that connection.
    const code = error instanceof DbAccessError ? error.code : undefined;
    if (code === 'TX_TAMPERED' || code === 'TENANT_CONTEXT_LEAKED') broken ??= error as Error;
    // Harmless no-op if the transaction already ended. If ROLLBACK itself fails the connection is
    // unusable: keep the original error and destroy the client.
    await client.query('ROLLBACK').catch((rollbackError: Error) => {
      broken ??= rollbackError;
    });
    throw error;
  } finally {
    client.removeListener('error', onError);
    client.release(broken); // an error destroys the client instead of returning it to the pool
  }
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
      const oldest = pendingAcquires.values().next().value;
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
export function assertOutsideTx(): void {
  const outer = activeTx.getStore();
  if (outer && !outer.settled) throw new DbAccessError('TX_NESTED');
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
      lookupPool = new pg.Pool({ ...loadAppDatabaseConfig(), ...settings });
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

/** Allows withTenant again after closeDatabase (a new pool is created lazily). */
export function openDatabase(logger?: AppLogger): void {
  closed = false;
  dbLogger = logger;
}

/** Ends the pool; withTenant rejects with DB_CLOSED until openDatabase (idempotent). */
export async function closeDatabase(): Promise<void> {
  closed = true;
  dbLogger = undefined;
  const current = [pool, ...lookupPools.values()];
  pool = undefined;
  lookupPools.clear();
  await Promise.all(current.map((p) => p?.end()));
}

/** Registered in AppModule: the pool lives with the Nest app (init opens, app.close() ends it). */
@Injectable()
export class DatabaseLifecycle implements OnModuleInit, OnApplicationShutdown {
  constructor(@Inject(LOGGER) private readonly logger: AppLogger) {}

  onModuleInit(): void {
    openDatabase(this.logger);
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

// DEVELOPMENT ONLY (S0-09c): the `make seed` fixture, called by src/seed.ts alone. Its directory
// write needs DB_MIGRATOR_*, which only the Compose `migrate` and `seed` containers receive.
export {
  createSeedTenant,
  DEMO_FIXTURE,
  type InitializeKeys,
  registerSeedDomain,
  SeedError,
  type SeedFixture,
  seedTenant,
} from './dev-seed.js';
