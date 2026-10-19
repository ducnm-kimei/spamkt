// TEST-ONLY database probes (ESLint forbids importing this file outside test files). They let tests
// try to bypass withTenant with raw SQL as spa_app, the role the API runs as, and prove it fails.
// Every connection is short-lived and closed here; no pool, client or Drizzle object is exported.
// Tenant fixtures themselves are written and read through withTenant, never through these probes.
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from '../../db/schema/index.js';
import { loadAppDatabaseConfig } from '../config/database.js';
import { runInTenant, type Tx } from './index.js';

export type Row = Record<string, unknown>;
export type Query = (text: string, params?: unknown[]) => Promise<Row[]>;

const bounded =
  (client: pg.ClientBase): Query =>
  async (text, params) =>
    (await client.query(text, params)).rows;

// Checks out the pool's connection and releases it without an error flag: pool.query() would
// destroy the client when the statement fails, and the probe must keep inspecting the same one.
const pooled =
  (pool: pg.Pool): Query =>
  async (text, params) => {
    const client = await pool.connect();
    try {
      return await bounded(client)(text, params);
    } finally {
      client.release();
    }
  };

/** Runs `steps` on one fresh spa_app connection (no tenant context), then closes it. */
export async function onFreshConnection<T>(steps: (query: Query) => Promise<T>): Promise<T> {
  const client = new pg.Client(loadAppDatabaseConfig());
  await client.connect();
  try {
    return await steps(bounded(client));
  } finally {
    await client.end();
  }
}

/**
 * Runs the real withTenant algorithm on a private pool with exactly one connection, then runs
 * `probe` on that same pooled connection outside any tenant transaction. Shows what the next user
 * of a pooled connection would inherit. fn's outcome is returned, not thrown, so callers can check
 * both a committed and a rolled-back transaction.
 */
export async function probeAfterPooledTenantTx<T>(
  tenantId: string,
  fn: (tx: Tx) => Promise<unknown>,
  probe: (query: Query) => Promise<T>,
): Promise<{ txError: unknown; probe: T; sameBackend: boolean }> {
  const pool = new pg.Pool({ ...loadAppDatabaseConfig(), max: 1 });
  try {
    const db = drizzle({ client: pool, schema });
    const pid = async () => (await pooled(pool)('SELECT pg_backend_pid() AS pid'))[0]!.pid;
    const before = await pid();
    let txError: unknown;
    await runInTenant(db, tenantId, fn).catch((error: unknown) => {
      txError = error ?? new Error('rejected');
    });
    const result = await probe(pooled(pool));
    return { txError, probe: result, sameBackend: before === (await pid()) };
  } finally {
    await pool.end();
  }
}

/** SQLSTATE of the rejected promise (Drizzle wraps pg errors in `cause`). Throws if it resolves. */
export async function sqlState(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return errorSqlState(error);
  }
  throw new Error('expected the statement to fail');
}

export function errorSqlState(error: unknown): string | undefined {
  const { code, cause } = (error ?? {}) as { code?: string; cause?: { code?: string } };
  return code ?? cause?.code;
}
