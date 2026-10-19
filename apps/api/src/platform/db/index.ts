// The only way the API reaches tenant data (CLAUDE.md invariant 1, tenant-data skill):
//
//   await withTenant(tenantId, async (tx) => tx.select().from(branches));
//
// withTenant validates the tenant id, opens a transaction on one pooled spa_app connection, sets
// app.tenant_id transaction-locally (set_config(..., true), never a session-level SET) and runs fn
// on that same connection. The RLS policies read app.tenant_id, so every query inside fn sees only
// that tenant, and the setting disappears at COMMIT/ROLLBACK before the connection returns to the
// pool. The pool and the root Drizzle database are deliberately not exported: there is no code path
// that queries tenant tables without a tenant (ESLint enforces the import boundary).
import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { z } from 'zod';
import * as schema from '../../db/schema/index.js';
import { loadAppDatabaseConfig } from '../config/database.js';

type Database = NodePgDatabase<typeof schema>;

/** The transaction handed to withTenant's callback, bound to the tenant's connection. */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

export class TenantContextError extends Error {
  override readonly name = 'TenantContextError';
  /** Stable code for the API error mapping (S0-04); the invalid value itself is never included. */
  readonly code = 'TENANT_ID_INVALID';
  constructor() {
    super('withTenant requires a tenant id in UUID format');
  }
}

const tenantIdSchema = z.uuid();

function parseTenantId(tenantId: unknown): string {
  const result = tenantIdSchema.safeParse(tenantId);
  if (!result.success) throw new TenantContextError();
  return result.data;
}

let state: { pool: pg.Pool; db: Database } | undefined;

// Lazy: importing this module neither reads DB_* nor connects, so DB-free code and tests still run.
function database(): Database {
  if (!state) {
    const pool = new pg.Pool(loadAppDatabaseConfig());
    // An idle client can fail (e.g. Postgres restarts). Without a listener the 'error' event would
    // crash the process; pg already drops that client from the pool. Only the SQLSTATE is logged.
    pool.on('error', (error: Error & { code?: string }) => {
      const line = { service: 'api', msg: 'idle database client error', code: error.code };
      process.stderr.write(`${JSON.stringify(line)}\n`);
    });
    state = { pool, db: drizzle({ client: pool, schema }) };
  }
  return state.db;
}

/**
 * @internal The withTenant algorithm on a given database. Exported only for
 * ./test-support.ts, which runs it on a one-connection pool to prove connection reuse is safe.
 * ESLint forbids importing it anywhere else.
 */
export async function runInTenant<T>(
  db: Database,
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  // Drizzle's transaction() runs BEGIN, the callback and COMMIT on one checked-out client; on any
  // error it issues ROLLBACK, rethrows the original error and releases the client in both cases.
  return db.transaction(async (tx) => {
    // Parameterized ($1) and transaction-local (is_local = true).
    await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`);
    return fn(tx);
  });
}

/**
 * Runs fn in a transaction scoped to one tenant and returns its result. Throws TenantContextError,
 * before any database access, if tenantId is not a UUID. If fn (or any query) throws, the
 * transaction is rolled back and the original error propagates.
 */
export async function withTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const id = parseTenantId(tenantId);
  return runInTenant(database(), id, fn);
}

/** Closes the pool (idempotent). A later withTenant opens a new one. */
export async function closeDatabase(): Promise<void> {
  const current = state;
  state = undefined;
  await current?.pool.end();
}

/** Registered in AppModule: app.close() (SIGTERM via enableShutdownHooks) drains the pool. */
@Injectable()
export class DatabaseLifecycle implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    await closeDatabase();
  }
}
