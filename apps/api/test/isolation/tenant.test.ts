// Tenant isolation through withTenant (CLAUDE.md invariant 1, S0-02, issue #24), against the Compose
// Postgres as spa_app only: no superuser or migrator credentials, RLS never disabled.
// Each test creates its own two tenants (UUID v7) through withTenant and removes them the same way,
// so tests are independent of order. Every expected SQL error runs in its own withTenant call (its
// own transaction), never after an aborted statement.
//
// Interim (owner decision on #23): spa_app may still INSERT/DELETE tenants, so fixtures create
// tenants as spa_app inside withTenant(newId). S0-09 moves tenant creation to the platform role.
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { branches, tenants } from '../../src/db/schema/index.js';
import {
  closeDatabase,
  DbAccessError,
  POOL_SETTINGS,
  withTenant,
  type Tx,
} from '../../src/platform/db/index.js';
import { errorSqlState, onFreshConnection, sqlState } from '../support/db.js';

interface Fixture {
  id: string;
  branchId: string;
}

const created: string[] = [];

async function createTenant(name: string): Promise<Fixture> {
  const id = uuidv7();
  created.push(id);
  const branchId = await withTenant(id, async (tx) => {
    await tx.insert(tenants).values({ id, tenantId: id, name });
    const [branch] = await tx
      .insert(branches)
      .values({ tenantId: id, name: `${name} - CS1` })
      .returning();
    return branch!.id;
  });
  return { id, branchId };
}

async function twoTenants(): Promise<[Fixture, Fixture]> {
  return [await createTenant('Spa A'), await createTenant('Spa B')];
}

/** What tenant `id` itself sees: its tenant rows and branch names. */
const snapshot = (id: string) =>
  withTenant(id, async (tx) => ({
    tenants: (await tx.select({ id: tenants.id, name: tenants.name }).from(tenants)).map(
      (t) => `${t.id}:${t.name}`,
    ),
    branches: (await tx.select({ id: branches.id, name: branches.name }).from(branches))
      .map((b) => `${b.id}:${b.name}`)
      .sort(),
  }));

const RLS_VIOLATION = '42501'; // new row violates row-level security policy

// Attempt every deletion; ids stay listed until their deletion succeeded; report all failures.
afterEach(async () => {
  const ids = [...created];
  const results = await Promise.allSettled(
    ids.map((id) =>
      withTenant(id, async (tx) => {
        await tx.delete(branches).where(eq(branches.tenantId, id));
        await tx.delete(tenants).where(eq(tenants.id, id));
      }),
    ),
  );
  ids.forEach((id, i) => {
    if (results[i]!.status === 'fulfilled') created.splice(created.indexOf(id), 1);
  });
  const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  if (errors.length > 0) throw new AggregateError(errors, 'tenant fixture cleanup failed');
});

afterAll(closeDatabase);

describe('withTenant: own tenant', () => {
  it('allows CRUD on its own rows', async () => {
    const a = await createTenant('Spa A');
    const id = await withTenant(a.id, async (tx) => {
      const [row] = await tx.insert(branches).values({ tenantId: a.id, name: 'CS2' }).returning();
      return row!.id;
    });
    const renamed = await withTenant(a.id, (tx) =>
      tx.update(branches).set({ name: 'CS2 mới' }).where(eq(branches.id, id)).returning(),
    );
    expect(renamed.map((r) => r.name)).toEqual(['CS2 mới']);
    expect((await snapshot(a.id)).branches).toContain(`${id}:CS2 mới`);
    const deleted = await withTenant(a.id, (tx) =>
      tx.delete(branches).where(eq(branches.id, id)).returning(),
    );
    expect(deleted).toHaveLength(1);
    expect((await snapshot(a.id)).branches).toEqual([`${a.branchId}:Spa A - CS1`]);
  });

  it('returns the callback result and commits its writes', async () => {
    const a = await createTenant('Spa A');
    const result = await withTenant(a.id, async (tx) => {
      await tx.update(tenants).set({ name: 'Spa A2' }).where(eq(tenants.id, a.id));
      return { ok: 42 };
    });
    expect(result).toEqual({ ok: 42 });
    expect((await snapshot(a.id)).tenants).toEqual([`${a.id}:Spa A2`]);
  });

  it('sets app.tenant_id transaction-locally', async () => {
    const a = await createTenant('Spa A');
    const rows = await withTenant(a.id, (tx) =>
      tx.execute(sql`SELECT current_setting('app.tenant_id') AS tenant`),
    );
    expect(rows.rows).toEqual([{ tenant: a.id }]);
  });
});

describe('withTenant: tenant A cannot touch tenant B', () => {
  it('does not see B rows, even when asking for them by id', async () => {
    const [a, b] = await twoTenants();
    const seen = await withTenant(a.id, async (tx) => ({
      tenants: await tx.select().from(tenants),
      branches: await tx.select().from(branches),
      byId: await tx.select().from(branches).where(eq(branches.id, b.branchId)),
      byTenant: await tx.select().from(tenants).where(eq(tenants.id, b.id)),
    }));
    expect(seen.tenants.map((t) => t.id)).toEqual([a.id]);
    expect(seen.branches.map((r) => r.id)).toEqual([a.branchId]);
    expect(seen.byId).toEqual([]);
    expect(seen.byTenant).toEqual([]);
  });

  it('updates zero B rows; B data unchanged', async () => {
    const [a, b] = await twoTenants();
    const before = await snapshot(b.id);
    const updated = await withTenant(a.id, async (tx) => [
      ...(await tx
        .update(branches)
        .set({ name: 'hacked' })
        .where(eq(branches.id, b.branchId))
        .returning()),
      ...(await tx.update(tenants).set({ name: 'hacked' }).where(eq(tenants.id, b.id)).returning()),
      ...(await tx
        .update(branches)
        .set({ name: 'hacked' })
        .where(eq(branches.tenantId, b.id))
        .returning()),
    ]);
    expect(updated).toEqual([]);
    expect(await snapshot(b.id)).toEqual(before);
  });

  it('deletes zero B rows; B data unchanged', async () => {
    const [a, b] = await twoTenants();
    const before = await snapshot(b.id);
    const deleted = await withTenant(a.id, async (tx) => [
      ...(await tx.delete(branches).where(eq(branches.id, b.branchId)).returning()),
      ...(await tx.delete(tenants).where(eq(tenants.id, b.id)).returning()),
    ]);
    expect(deleted).toEqual([]);
    expect(await snapshot(b.id)).toEqual(before);
    expect(before.branches).toHaveLength(1);
  });

  it('cannot insert a branch carrying B tenant_id', async () => {
    const [a, b] = await twoTenants();
    const before = await snapshot(b.id);
    const insert = withTenant(a.id, (tx) =>
      tx.insert(branches).values({ tenantId: b.id, name: 'cài cắm' }),
    );
    expect(await sqlState(insert)).toBe(RLS_VIOLATION);
    expect(await snapshot(b.id)).toEqual(before);
  });

  it('cannot insert a tenant row for another tenant id', async () => {
    const [a, b] = await twoTenants();
    const other = uuidv7();
    created.push(other); // cleaned up if the insert were ever to succeed
    const insertNew = withTenant(a.id, (tx) =>
      tx.insert(tenants).values({ id: other, tenantId: other, name: 'giả mạo' }),
    );
    expect(await sqlState(insertNew)).toBe(RLS_VIOLATION);
    const insertB = withTenant(a.id, (tx) =>
      tx.insert(tenants).values({ id: b.id, tenantId: b.id, name: 'giả mạo' }),
    );
    expect(await sqlState(insertB)).toBe(RLS_VIOLATION);
    expect((await snapshot(other)).tenants).toEqual([]);
  });

  it('cannot move its own rows to B (UPDATE tenant_id)', async () => {
    const [a, b] = await twoTenants();
    const beforeA = await snapshot(a.id);
    const beforeB = await snapshot(b.id);
    const moveBranch = withTenant(a.id, (tx) =>
      tx.update(branches).set({ tenantId: b.id }).where(eq(branches.id, a.branchId)),
    );
    expect(await sqlState(moveBranch)).toBe(RLS_VIOLATION);
    const moveTenant = withTenant(a.id, (tx) =>
      tx.update(tenants).set({ tenantId: b.id }).where(eq(tenants.id, a.id)),
    );
    expect(await sqlState(moveTenant)).toBe(RLS_VIOLATION);
    expect(await snapshot(a.id)).toEqual(beforeA);
    expect(await snapshot(b.id)).toEqual(beforeB);
  });

  it('keeps concurrent transactions of A and B apart', async () => {
    const [a, b] = await twoTenants();
    const look = (f: Fixture) =>
      withTenant(f.id, async (tx) => {
        await tx.execute(sql`SELECT pg_sleep(0.02)`); // overlap the transactions
        return (await tx.select({ id: branches.id }).from(branches)).map((r) => r.id);
      });
    const runs = await Promise.all(Array.from({ length: 10 }, (_, i) => look(i % 2 ? b : a)));
    runs.forEach((ids, i) => expect(ids).toEqual([i % 2 ? b.branchId : a.branchId]));
  });
});

describe('withTenant: transactions', () => {
  it('rolls back and rethrows the original error when the callback throws', async () => {
    const a = await createTenant('Spa A');
    const failure = new Error('boom');
    let inserted = '';
    const run = withTenant(a.id, async (tx) => {
      const [row] = await tx.insert(branches).values({ tenantId: a.id, name: 'tạm' }).returning();
      inserted = row!.id;
      throw failure;
    });
    await expect(run).rejects.toBe(failure);
    expect(inserted).not.toBe('');
    expect((await snapshot(a.id)).branches).toEqual([`${a.branchId}:Spa A - CS1`]);
  });

  it('rolls back earlier writes when a later statement fails', async () => {
    const a = await createTenant('Spa A');
    const run = withTenant(a.id, async (tx) => {
      await tx.update(tenants).set({ name: 'không lưu' }).where(eq(tenants.id, a.id));
      await tx.insert(branches).values({ tenantId: uuidv7(), name: 'x' }); // RLS violation
    });
    expect(await sqlState(run)).toBe(RLS_VIOLATION);
    expect((await snapshot(a.id)).tenants).toEqual([`${a.id}:Spa A`]);
  });

  it('keeps working after failed transactions (connections are released)', async () => {
    const a = await createTenant('Spa A');
    const failures = Array.from({ length: 15 }, () =>
      withTenant(a.id, (tx) => tx.execute(sql`SELECT 1/0`)).catch(errorSqlState),
    );
    expect(await Promise.all(failures)).toEqual(Array(15).fill('22012'));
    expect((await snapshot(a.id)).branches).toHaveLength(1);
  });
});

const pidOf = async (tx: Tx) =>
  (await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;

/** The synchronous or asynchronous failure of `run`, for error-shape assertions. */
async function failureOf(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
}

describe('withTenant: guards', () => {
  it('rejects with TX_ABORTED when fn swallows a SQL error, and commits nothing', async () => {
    const [a] = await twoTenants();
    const run = withTenant(a.id, async (tx) => {
      await tx.insert(branches).values({ tenantId: a.id, name: 'không được lưu' });
      // Duplicate primary key, caught and ignored: Postgres has aborted the transaction.
      await tx
        .insert(tenants)
        .values({ id: a.id, tenantId: a.id, name: 'trùng' })
        .catch(() => null);
      return 'ok';
    });
    expect(await sqlState(run)).toBe('TX_ABORTED');
    expect((await snapshot(a.id)).branches).toEqual([`${a.branchId}:Spa A - CS1`]);
  });

  it('rejects with TX_TAMPERED when fn replaces the transaction, and commits nothing', async () => {
    const [a] = await twoTenants();
    const run = withTenant(a.id, async (tx) => {
      await tx.insert(branches).values({ tenantId: a.id, name: 'trước ROLLBACK' });
      await tx.execute(sql`ROLLBACK`);
      await tx.execute(sql`BEGIN`);
      await tx.execute(sql`SELECT set_config('app.tenant_id', ${a.id}, true)`);
      await tx.insert(branches).values({ tenantId: a.id, name: 'sau ROLLBACK' });
    });
    expect(await sqlState(run)).toBe('TX_TAMPERED');
    expect((await snapshot(a.id)).branches).toEqual([`${a.branchId}:Spa A - CS1`]);
  });

  it('rejects with TX_TAMPERED when fn ends the transaction itself', async () => {
    const [a] = await twoTenants();
    const run = withTenant(a.id, (tx) => tx.execute(sql`ROLLBACK`));
    expect(await sqlState(run)).toBe('TX_TAMPERED');
  });

  it('rejects with TX_TAMPERED when fn switches to another tenant; no write reaches B', async () => {
    const [a, b] = await twoTenants();
    const before = await snapshot(b.id);
    const run = withTenant(a.id, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', ${b.id}, true)`);
      await tx.insert(branches).values({ tenantId: b.id, name: 'cài cắm' });
    });
    expect(await sqlState(run)).toBe('TX_TAMPERED');
    expect(await snapshot(b.id)).toEqual(before);
  });

  it('rejects the leaking call (not the next one) when fn sets a session-level tenant', async () => {
    const [a] = await twoTenants();
    let pidA = 0;
    const leak = withTenant(a.id, async (tx) => {
      pidA = await pidOf(tx);
      await tx.execute(sql`SELECT set_config('app.tenant_id', ${a.id}, false)`);
    });
    expect(await sqlState(leak)).toBe('TENANT_CONTEXT_LEAKED');
    // That connection was destroyed; the next caller gets a clean one.
    const next = await withTenant(a.id, async (tx) => ({
      pid: await pidOf(tx),
      branches: (await tx.select().from(branches)).length,
    }));
    expect(next.pid).not.toBe(pidA);
    expect(next.branches).toBe(1);
  });

  it('makes the tx and its builders unusable once withTenant has settled', async () => {
    const [a, b] = await twoTenants();
    let leaked: Tx | undefined;
    let pending: PromiseLike<unknown> | undefined;
    const pidA = await withTenant(a.id, async (tx) => {
      leaked = tx;
      pending = tx.select().from(branches).where(eq(branches.tenantId, a.id)); // never awaited
      return pidOf(tx);
    });
    for (const run of [() => leaked!.select().from(branches), () => pending!]) {
      const error = await failureOf(run);
      expect(error).toBeInstanceOf(DbAccessError);
      expect(error).toMatchObject({ code: 'TX_SETTLED' });
      // No SQL text or parameters (they could carry customer data into logs).
      expect(String((error as Error).message)).not.toMatch(/select|params|branches|[0-9a-f]{8}-/i);
    }
    // Same pooled connection, now B's transaction: the stale handle still cannot reach it.
    const seen = await withTenant(b.id, async (tx) => ({
      pid: await pidOf(tx),
      stale: errorSqlState(await failureOf(() => leaked!.select().from(branches))),
      own: (await tx.select({ id: branches.id }).from(branches)).map((r) => r.id),
    }));
    expect(seen).toEqual({ pid: pidA, stale: 'TX_SETTLED', own: [b.branchId] });
  });

  it('refuses tx.transaction() at runtime', async () => {
    const [a] = await twoTenants();
    const run = withTenant(a.id, async (tx) =>
      (tx as unknown as { transaction: (f: () => unknown) => unknown }).transaction(() => 1),
    );
    expect(await sqlState(run)).toBe('TX_NESTED');
  });

  it('rejects a nested withTenant with TX_NESTED and rolls the outer one back', async () => {
    const [a, b] = await twoTenants();
    const inner = vi.fn(async () => 'inner');
    const run = withTenant(a.id, async (tx) => {
      await tx.update(tenants).set({ name: 'không lưu' }).where(eq(tenants.id, a.id));
      return withTenant(b.id, inner);
    });
    expect(await sqlState(run)).toBe('TX_NESTED');
    expect(inner).not.toHaveBeenCalled();
    expect((await snapshot(a.id)).tenants).toEqual([`${a.id}:Spa A`]);
  });

  it('allows a new withTenant from work that outlives the callback', async () => {
    const [a] = await twoTenants();
    let later: Promise<number> | undefined;
    await withTenant(a.id, async () => {
      later = new Promise((resolve) => setTimeout(resolve, 10)).then(() =>
        withTenant(a.id, async (tx) => (await tx.select().from(branches)).length),
      );
    });
    expect(await later).toBe(1);
  });

  it('bounds connections, statements, queries and idle transactions', async () => {
    expect(POOL_SETTINGS).toMatchObject({
      keepAlive: true,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 15_000,
      query_timeout: 20_000,
      idle_in_transaction_session_timeout: 30_000,
    });
    expect(POOL_SETTINGS.query_timeout).toBeGreaterThan(POOL_SETTINGS.statement_timeout);
    const [a] = await twoTenants();
    const rows = await withTenant(a.id, (tx) =>
      tx.execute(sql`SELECT current_setting('statement_timeout') AS statement,
        current_setting('idle_in_transaction_session_timeout') AS idle,
        current_setting('application_name') AS app`),
    );
    expect(rows.rows).toEqual([{ statement: '15s', idle: '30s', app: 'spamkt-api' }]);
  });

  it('discards connections that die mid-transaction without leaking pool slots', async () => {
    const [a] = await twoTenants();
    // More attempts than the pool size (10): a leaked slot would make a later call time out (5 s).
    for (let i = 0; i < 12; i++) {
      const kill = withTenant(a.id, (tx) =>
        tx.execute(sql`SELECT pg_terminate_backend(pg_backend_pid())`),
      );
      await expect(kill).rejects.toBeDefined();
    }
    expect((await snapshot(a.id)).branches).toHaveLength(1);
  }, 20_000);
});

describe('withTenant: tenant id validation', () => {
  it.each([
    ['empty', ''],
    ['not a uuid', 'tenant-a'],
    ['sql injection', "00000000-0000-0000-0000-000000000000'; SET app.tenant_id = 'x"],
    ['uuid with spaces', ' 0192f6e4-0b5d-7c1a-8f00-000000000001'],
    ['undefined', undefined],
    ['null', null],
    ['number', 42],
  ])('rejects %s before calling back or touching the database', async (_name, value) => {
    const fn = vi.fn<(tx: Tx) => Promise<string>>(async () => 'ran');
    const run = withTenant(value as string, fn);
    await expect(run).rejects.toBeInstanceOf(DbAccessError);
    await expect(run).rejects.toMatchObject({ code: 'TENANT_ID_INVALID' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('validates before reading the database configuration', async () => {
    // A fresh module instance has no pool yet; with a broken DB config, reaching the pool would
    // fail with DatabaseConfigError instead.
    vi.resetModules();
    const fresh = await import('../../src/platform/db/index.js');
    vi.stubEnv('DB_USER', 'not_spa_app');
    try {
      await expect(fresh.withTenant('nope', async () => 1)).rejects.toMatchObject({
        code: 'TENANT_ID_INVALID',
      });
      await expect(fresh.withTenant(uuidv7(), async () => 1)).rejects.toMatchObject({
        name: 'DatabaseConfigError',
      });
    } finally {
      vi.unstubAllEnvs();
      await fresh.closeDatabase();
    }
  });
});

describe('pool lifecycle', () => {
  it('closeDatabase rejects later calls with DB_CLOSED until openDatabase', async () => {
    vi.resetModules();
    const fresh = await import('../../src/platform/db/index.js');
    const id = uuidv7();
    const count = (tx: Tx) => tx.select().from(tenants);
    expect(await fresh.withTenant(id, count)).toEqual([]);
    await fresh.closeDatabase();
    await fresh.closeDatabase(); // idempotent
    await expect(fresh.withTenant(id, count)).rejects.toMatchObject({ code: 'DB_CLOSED' });
    fresh.openDatabase();
    expect(await fresh.withTenant(id, count)).toEqual([]);
    await fresh.closeDatabase();
  });

  it('serves two Nest apps one after the other in one process', async () => {
    vi.resetModules();
    const { createApp } = await import('../../src/app.module.js');
    const { loadApiConfig } = await import('../../src/platform/config/config.module.js');
    const fresh = await import('../../src/platform/db/index.js');
    // Explicit config for createApp(); the pool still reads DB_* itself until issue #26.
    const config = loadApiConfig({ NODE_ENV: 'test', DB_PASSWORD: 'unused-by-pool' });
    const id = uuidv7();
    for (let round = 0; round < 2; round++) {
      const app = await createApp(config);
      await app.init();
      expect(await fresh.withTenant(id, (tx) => tx.select().from(tenants))).toEqual([]);
      await app.close();
      await expect(fresh.withTenant(id, async () => 1)).rejects.toMatchObject({
        code: 'DB_CLOSED',
      });
    }
  });
});

describe('without withTenant, tenant tables error (never an empty result)', () => {
  const tables = ['tenants', 'branches'];

  it.each(tables)('%s: fails on a fresh connection while rows exist', async (table) => {
    const [a] = await twoTenants();
    expect((await snapshot(a.id)).branches).toHaveLength(1); // populated: no zero-row pass
    const count = onFreshConnection((q) => q(`SELECT count(*) FROM ${table}`));
    expect(await sqlState(count)).toBe('42704'); // app.tenant_id unrecognized
    const write = onFreshConnection((q) => q(`DELETE FROM ${table}`));
    expect(await sqlState(write)).toBe('42704');
  });

  // withTenant reads the setting a reused connection carries before setting its own and rejects
  // (TENANT_CONTEXT_LEAKED) unless it is unset or empty. The raw same-connection sequence after
  // COMMIT/ROLLBACK (empty setting, uuid cast fails) is in test/db/migration.test.ts.
  it.each([
    ['commit', async () => undefined],
    ['rollback', async () => Promise.reject(new Error('rollback'))],
    ['SQL error', (tx: Tx) => tx.execute(sql`SELECT 1/0`)],
  ])('the pooled connection reused after %s carries no tenant', async (kind, fn) => {
    const [a, b] = await twoTenants();
    let pidA = 0;
    const first = withTenant(a.id, async (tx) => {
      pidA = await pidOf(tx);
      await fn(tx);
    });
    if (kind === 'commit') await first;
    else await expect(first).rejects.toBeDefined();
    const seen = await withTenant(b.id, async (tx) => ({
      pid: await pidOf(tx),
      own: (await tx.select({ id: branches.id }).from(branches)).map((r) => r.id),
    }));
    expect(seen).toEqual({ pid: pidA, own: [b.branchId] });
  });
});
