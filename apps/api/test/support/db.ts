// TEST-ONLY database probes, outside src/ so they are never built into dist/; ESLint lets only test
// files import this module, and only this directory (besides platform/db) may use the pg driver.
// The probes try to bypass withTenant with raw SQL as spa_app, the role the API runs as, to prove
// it fails. Each connection is short-lived and closed here; no pool, client or Drizzle object is
// exported. Tenant fixtures are written and read through withTenant, never through these probes.
import pg from 'pg';
import { loadAppDatabaseConfig } from '../../src/platform/config/database.js';

export type Row = Record<string, unknown>;
export type Query = (text: string, params?: unknown[]) => Promise<Row[]>;

/** Runs `steps` on one fresh spa_app connection (no tenant context), then closes it. */
export async function onFreshConnection<T>(steps: (query: Query) => Promise<T>): Promise<T> {
  const client = new pg.Client(loadAppDatabaseConfig());
  await client.connect();
  try {
    return await steps(async (text, params) => (await client.query(text, params)).rows);
  } finally {
    await client.end();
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

/** The error `run` throws or rejects with. Throws if it succeeds. */
export async function failureOf(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
}
