// The only way the API reaches tenant data (CLAUDE.md invariant 1, tenant-data skill):
//
//   await withTenant(tenantId, async (tx) => tx.select().from(branches));
//
// withTenant validates the tenant id, checks out one spa_app connection, runs BEGIN, sets
// app.tenant_id transaction-locally (set_config(..., true), never a session-level SET) and runs fn
// with a Drizzle handle bound to that connection only. The RLS policies read app.tenant_id, so every
// query in fn sees only that tenant; the setting disappears at COMMIT/ROLLBACK. The pool and any
// root Drizzle database stay private: no code path queries tenant tables without a tenant
// (ESLint enforces the import boundary).
import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { z } from 'zod';
import * as schema from '../../db/schema/index.js';
import { loadAppDatabaseConfig } from '../config/database.js';

/**
 * Query handle given to withTenant's callback, valid only until withTenant settles. The callback
 * already runs in a transaction; nested transactions are not offered.
 */
export type Tx = Omit<NodePgDatabase<typeof schema>, 'transaction' | '$client'>;

const MESSAGES = {
  TENANT_ID_INVALID: 'withTenant requires a tenant id in UUID format',
  TX_NESTED: 'withTenant cannot be nested: pass the outer tx instead',
  TX_SETTLED: 'this tx belongs to a withTenant call that has already finished',
  TX_ABORTED: 'the transaction was aborted by an earlier SQL error and has been rolled back',
  TENANT_CONTEXT_LEAKED: 'a pooled connection still carried a tenant context; it was discarded',
  DB_CLOSED: 'the database pool has been closed',
} as const;

/** Stable `code` for the API error mapping (S0-04). Messages never include the tenant id. */
export class DbAccessError extends Error {
  override readonly name = 'DbAccessError';
  constructor(readonly code: keyof typeof MESSAGES) {
    super(MESSAGES[code]);
  }
}

const tenantIdSchema = z.uuid();
// Set while a callback runs, so a nested withTenant fails fast instead of waiting for a second
// pooled connection (which deadlocks once the pool is exhausted).
const activeTx = new AsyncLocalStorage<{ settled: boolean }>();

let pool: pg.Pool | undefined;
let closed = false;

// Lazy: importing this module neither reads DB_* nor connects, so DB-free code and tests still run.
function getPool(): pg.Pool {
  if (closed) throw new DbAccessError('DB_CLOSED');
  if (!pool) {
    pool = new pg.Pool({
      ...loadAppDatabaseConfig(),
      application_name: 'spamkt-api',
      max: 10,
      connectionTimeoutMillis: 5_000, // fail instead of waiting forever for a free connection
      idleTimeoutMillis: 30_000,
      // Session settings sent at connect time (not tenant context): bound runaway statements and
      // transactions left open by a stuck callback.
      statement_timeout: 15_000,
      idle_in_transaction_session_timeout: 30_000,
    });
    // An idle client can fail (e.g. Postgres restarts). Without a listener the 'error' event would
    // crash the process; pg already drops that client from the pool. Only the SQLSTATE is logged.
    pool.on('error', (error: Error & { code?: string }) => {
      const line = { service: 'api', msg: 'idle database client error', code: error.code };
      process.stderr.write(`${JSON.stringify(line)}\n`);
    });
  }
  return pool;
}

/**
 * Runs fn in a transaction scoped to one tenant and returns its result after COMMIT.
 * Throws DbAccessError before any database access if tenantId is not a UUID (TENANT_ID_INVALID),
 * when called inside another withTenant callback (TX_NESTED) or after closeDatabase (DB_CLOSED).
 * If fn or a query throws, the transaction is rolled back and the original error propagates. If fn
 * swallowed a SQL error, Postgres turns COMMIT into ROLLBACK: that rejects with TX_ABORTED instead
 * of reporting writes that were not saved.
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
  const state = { settled: false };
  // fn gets a Drizzle handle on this client only, and it stops working once withTenant settles.
  const guarded = {
    query: (...args: Parameters<pg.PoolClient['query']>) => {
      if (state.settled) throw new DbAccessError('TX_SETTLED');
      return (client.query as (...a: unknown[]) => unknown)(...args);
    },
  };
  try {
    await client.query('BEGIN');
    // One round trip: read what the connection carried before (must be unset or empty), then set
    // the tenant transaction-locally. Parameterized, never interpolated.
    const { rows } = await client.query<{ previous: string | null }>(
      "SELECT current_setting('app.tenant_id', true) AS previous, set_config('app.tenant_id', $1, true)",
      [parsed.data],
    );
    if (rows[0]?.previous) {
      broken ??= new DbAccessError('TENANT_CONTEXT_LEAKED');
      throw broken;
    }
    const tx = drizzle({ client: guarded as unknown as pg.PoolClient, schema });
    let result: T;
    try {
      result = await activeTx.run(state, () => fn(tx));
    } finally {
      state.settled = true;
    }
    const commit = await client.query('COMMIT');
    if (commit.command !== 'COMMIT') throw new DbAccessError('TX_ABORTED');
    return result;
  } catch (error) {
    state.settled = true;
    // Harmless no-op if COMMIT already ended the transaction. If ROLLBACK itself fails the
    // connection is unusable: keep the original error and destroy the client.
    await client.query('ROLLBACK').catch((rollbackError: Error) => {
      broken ??= rollbackError;
    });
    throw error;
  } finally {
    client.removeListener('error', onError);
    client.release(broken); // an error destroys the client instead of returning it to the pool
  }
}

/** Closes the pool for good (idempotent): later withTenant calls reject with DB_CLOSED. */
export async function closeDatabase(): Promise<void> {
  closed = true;
  const current = pool;
  pool = undefined;
  await current?.end();
}

/** Registered in AppModule: app.close() (SIGTERM via enableShutdownHooks) drains the pool. */
@Injectable()
export class DatabaseLifecycle implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    await closeDatabase();
  }
}
