// TEST-ONLY database probes, outside src/ so they are never built into dist/; ESLint lets only test
// files import this module, and only this directory (besides platform/db) may use the pg driver.
// The probes try to bypass withTenant with raw SQL as spa_app, the role the API runs as, to prove
// it fails. Each connection is short-lived and closed here; no pool, client or Drizzle object is
// exported. Tenant fixtures are written and read through withTenant, never through these probes.
// onRelayConnection does the same as spa_relay (the outbox relay role, S0-08), to prove what it can
// and cannot do; onGatewayConnection probes spa_gateway (S2-07a). The tools container receives
// DB_RELAY_* and DB_GATEWAY_* for these tests (compose.yaml).
import pg from 'pg';
import { vi } from 'vitest';
import { z } from 'zod';
import {
  loadAppDatabaseConfig,
  loadRelayDatabaseConfig,
  type RelayDatabaseConfig,
} from '../../src/platform/config/database.js';
import { sqlStateOf } from '../../src/platform/db/index.js';

export type Row = Record<string, unknown>;
export type Query = (text: string, params?: unknown[]) => Promise<Row[]>;

/** Runs `steps` on one fresh spa_app connection (no tenant context), then closes it. */
export function onFreshConnection<T>(steps: (query: Query) => Promise<T>): Promise<T> {
  return onConnection(loadAppDatabaseConfig(), steps);
}

/** Runs `steps` on one fresh spa_relay connection (never sets a tenant), then closes it. */
export function onRelayConnection<T>(
  steps: (query: Query) => Promise<T>,
  config: RelayDatabaseConfig = loadRelayDatabaseConfig(),
): Promise<T> {
  return onConnection(config, steps);
}

/** Runs `steps` on one fresh spa_gateway connection (no tenant context), then closes it. */
export function onGatewayConnection<T>(steps: (query: Query) => Promise<T>): Promise<T> {
  const parsed = z
    .object({
      DB_GATEWAY_USER: z.literal('spa_gateway'),
      DB_GATEWAY_PASSWORD: z.string().min(1),
    })
    .safeParse(process.env);
  if (!parsed.success) throw new Error('DB_GATEWAY_USER and DB_GATEWAY_PASSWORD are invalid');
  const { DB_GATEWAY_USER: user, DB_GATEWAY_PASSWORD: password } = parsed.data;
  const { host, port, database } = loadAppDatabaseConfig();
  return onConnection({ host, port, database, user, password }, steps);
}

async function onConnection<T>(
  config: pg.ClientConfig,
  steps: (query: Query) => Promise<T>,
): Promise<T> {
  const client = new pg.Client(config);
  await client.connect();
  try {
    return await steps(async (text, params) => (await client.query(text, params)).rows);
  } finally {
    await client.end();
  }
}

/** SQLSTATE (or app error code) of the rejected promise. Throws if it resolves. */
export async function sqlState(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return errorSqlState(error);
  }
  throw new Error('expected the statement to fail');
}

/** sqlStateOf, else the error's own `code` (DbAccessError TX_*, TenantKeyError). */
export function errorSqlState(error: unknown): string | undefined {
  return sqlStateOf(error) ?? (error as { code?: string } | undefined)?.code;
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

/** Spies on pg.Pool#on to hand out the pool's 'error' listener (no pool is exposed). */
export function spyPoolErrorListener() {
  const on = vi.spyOn(pg.Pool.prototype, 'on');
  const listener = () =>
    on.mock.calls.find(([event]) => event === 'error')?.[1] as ((e: Error) => void) | undefined;
  return { listener, restore: () => on.mockRestore() };
}

/** Counters of the next pg.Pool created (spied through Pool#on; the pool itself is not exposed). */
export function spyPoolCounts() {
  const on = vi.spyOn(pg.Pool.prototype, 'on');
  const pool = () => on.mock.contexts.find((c) => c instanceof pg.Pool) as pg.Pool | undefined;
  return {
    counts: () => {
      const p = pool();
      return p && { total: p.totalCount, idle: p.idleCount, waiting: p.waitingCount };
    },
    restore: () => on.mockRestore(),
  };
}

/** Makes `new pg.Client(...)` throw `message` (a failing connection setup) until restored. */
export function failClientConstruction(message: string) {
  const spy = vi.spyOn(pg, 'Client').mockImplementation(function () {
    throw new Error(message);
  } as never);
  return { calls: () => spy.mock.calls.length, restore: () => spy.mockRestore() };
}

/** Records the SQL text and values of every pg.Client query; `stall` makes a matching text hang. */
export function spyClientQueries(stall?: string) {
  const original = pg.Client.prototype.query;
  const calls: { text: string; values: unknown }[] = [];
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const config = args[0] as string | { text: string; values?: unknown };
    const text = typeof config === 'string' ? config : config.text;
    calls.push({ text, values: typeof config === 'string' ? args[1] : config.values });
    if (text === stall) return new Promise(() => undefined);
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as never);
  return { calls, restore: () => spy.mockRestore() };
}

/** Makes the pg.Client query whose text is `text` settle with `answer` (rows, or an Error to reject
 * with) without reaching Postgres, until restored; callback (pool.query) and promise styles. */
export function answerClientQuery(text: string, answer: Row[] | Error) {
  const original = pg.Client.prototype.query as (...a: unknown[]) => unknown;
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const config = args[0] as string | { text: string };
    if ((typeof config === 'string' ? config : config.text) !== text) {
      return original.apply(this, args);
    }
    const result = answer instanceof Error ? undefined : { rows: answer };
    const callback = args.findLast((a) => typeof a === 'function') as
      ((error: Error | null, res?: { rows: Row[] }) => void) | undefined;
    if (callback) {
      queueMicrotask(() => (result ? callback(null, result) : callback(answer as Error)));
      return undefined;
    }
    return result ? Promise.resolve(result) : Promise.reject(answer as Error);
  } as never);
  return { restore: () => spy.mockRestore() };
}

/** Holds every pg.Client query whose text is `text` (callback or promise style; only on clients of
 * `applicationName` when given) until open(), which sends the held ones and lets later ones
 * through; restore() also opens. */
export function gateClientQuery(text: string, applicationName?: string) {
  const original = pg.Client.prototype.query as (...a: unknown[]) => unknown;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  let held = 0;
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const config = args[0] as string | { text: string };
    const name = (this as unknown as { connectionParameters: { application_name?: string } })
      .connectionParameters.application_name;
    const other = applicationName !== undefined && name !== applicationName;
    if ((typeof config === 'string' ? config : config.text) !== text || other) {
      return original.apply(this, args);
    }
    held += 1;
    const sent = opened.then(() => original.apply(this, args));
    return args.some((a) => typeof a === 'function') ? undefined : sent;
  } as never);
  return {
    held: () => held,
    open,
    restore: () => {
      open();
      spy.mockRestore();
    },
  };
}

/** Makes every COMMIT first run a failing statement, so Postgres answers it ROLLBACK (an aborted
 * transaction), until restored. */
export function abortBeforeCommit() {
  const original = pg.Client.prototype.query as (...a: unknown[]) => Promise<unknown>;
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    if (args[0] === 'COMMIT') await original.call(this, 'SELECT 1/0').catch(() => undefined);
    return original.apply(this, args);
  } as never);
  return { restore: () => spy.mockRestore() };
}
