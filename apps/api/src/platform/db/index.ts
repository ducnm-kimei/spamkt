// The only way the API reaches tenant data (CLAUDE.md invariant 1, tenant-data skill):
//
//   await withTenant(tenantId, async (tx) => tx.select().from(branches));
//
// withTenant validates the tenant id, checks out one spa_app connection, runs BEGIN, sets
// app.tenant_id transaction-locally (set_config(..., true), never a session-level SET) and runs fn
// with a Drizzle handle bound to that connection only. The RLS policies read app.tenant_id, so every
// query in fn sees only that tenant; the setting disappears at COMMIT/ROLLBACK. The pool and any
// root Drizzle database stay private: no code path queries tenant tables without a tenant
// (ESLint enforces the import boundary). The one tenant-free call is ping() (GET /readyz): SELECT 1
// on a pooled connection, no tenant context, no table.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { entityKind } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { z } from 'zod';
import * as schema from '../../db/schema/index.js';
import { loadAppDatabaseConfig } from '../config/database.js';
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

/** What withTenant accepts as a tenant id; repositories reuse it so both checks stay identical. */
export const tenantIdSchema = z.uuid();

/**
 * SQLSTATE of a pg error, or of a driver (Drizzle) error wrapping one as `cause`; undefined for
 * anything else, including DbAccessError (its codes are not SQLSTATEs). Repositories map on it.
 */
export function sqlStateOf(error: unknown): string | undefined {
  // A SQLSTATE always holds a digit, which tells it apart from a 5-letter errno such as EPIPE.
  const isState = (v: unknown): v is string =>
    typeof v === 'string' && /^(?=.*\d)[0-9A-Z]{5}$/.test(v);
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  if (error instanceof DbAccessError) return undefined;
  if (isState(code)) return code;
  return isState(cause?.code) ? cause.code : undefined;
}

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
let dbLogger: AppLogger | undefined; // from openDatabase until closeDatabase

// Lazy: importing this module neither reads DB_* nor connects, so DB-free code and tests still run.
function getPool(): pg.Pool {
  if (closed) throw new DbAccessError('DB_CLOSED');
  if (!pool) {
    pool = new pg.Pool({ ...loadAppDatabaseConfig(), ...POOL_SETTINGS });
    // An idle client can fail (e.g. Postgres restarts). Without a listener the 'error' event would
    // crash the process; pg already drops that client from the pool. Only the SQLSTATE is logged.
    // Read when the error happens: the app logger, else (scripts, tests) a stderr one.
    pool.on('error', (error: Error & { code?: unknown }) => {
      const logger = dbLogger ?? createLogger('error', process.stderr);
      logger.error(LOG.dbIdleError, {
        code: typeof error.code === 'string' ? error.code : undefined,
      });
    });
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
  const outer = activeTx.getStore();
  if (outer && !outer.settled) throw new DbAccessError('TX_NESTED');

  const client = await getPool().connect();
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

/**
 * Readiness check (GET /readyz) of the pool withTenant serves from: checks out one pooled spa_app
 * connection and runs `SELECT 1`. The only tenant-free entry point here, and safe as such: no
 * tenant context is set and no table is read, so it can neither see nor change tenant data.
 * Resolves when the pool answered within `timeoutMs`; rejects otherwise (DB_CLOSED, connect or
 * query error, or the deadline, e.g. every connection is checked out). After the deadline a late
 * checkout is released at once and the query is bounded by the same deadline (query_timeout).
 */
export async function ping(timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  let late = false;
  const work = (async () => {
    const client = await getPool().connect();
    let broken: Error | undefined;
    const onError = (error: Error) => {
      broken ??= error;
    };
    client.on('error', onError); // as in withTenant: a dying backend must not crash the process
    try {
      if (late) return;
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
      await client.query({ text: 'SELECT 1', query_timeout: remaining } as pg.QueryConfig);
    } catch (error) {
      broken ??= error as Error; // timed out or failed: destroy, do not reuse
      throw error;
    } finally {
      client.removeListener('error', onError);
      client.release(broken);
    }
  })();
  work.catch(() => undefined); // after the deadline the outcome no longer matters
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = true;
      reject(new Error('database ping timed out'));
    }, timeoutMs);
  });
  try {
    await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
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
  const current = pool;
  pool = undefined;
  await current?.end();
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
