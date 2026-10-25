// Tenant isolation through withTenant (CLAUDE.md invariant 1, S0-02, issue #24), against the Compose
// Postgres as spa_app only: no superuser or migrator credentials, RLS never disabled.
// Each test creates its own fresh tenants (UUID v7): the tenant row as spa_platform
// (test/support/tenant-fixture.ts, S1-03d), its branch through withTenant. Tenants are retained, never
// deleted (RLS hides them from every other tenant), so tests are independent of order and no
// assertion assumes an empty table. Every expected SQL error runs in its own withTenant call (its own
// transaction), never after an aborted statement.
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { branches, tenants, users } from '../../src/db/schema/index.js';
import { createLogger, type DestinationStream, LOG } from '@spamkt/logger';
import { loadAppDatabaseConfig } from '../../src/platform/config/database.js';
import {
  closeDatabase,
  DbAccessError,
  openDatabase,
  poolMax,
  POOL_SETTINGS,
  withTenant,
  type Tx,
} from '../../src/platform/db/index.js';
import {
  answerClientQuery,
  errorSqlState,
  failureOf,
  onFreshConnection,
  sqlState,
} from '../support/db.js';
import { createTestTenant, freshSlug } from '../support/tenant-fixture.js';

interface Fixture {
  id: string;
  branchId: string;
}

async function createTenant(name: string): Promise<Fixture> {
  const id = await createTestTenant(name);
  const branchId = await withTenant(id, async (tx) => {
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

/**
 * Asserts `run` is refused by the table ACL, not by a policy: the same SQLSTATE 42501, told apart by
 * the server's message anywhere in the cause chain ("permission denied for table tenants").
 * spa_app holds no INSERT or DELETE on tenants (S1-03g, migration 0009).
 */
async function expectNoTenantGrant(run: Promise<unknown>) {
  const error = await failureOf(() => run);
  expect(errorSqlState(error)).toBe('42501');
  const messages: string[] = [];
  for (let e = error as { message?: string; cause?: unknown } | undefined; e; e = e.cause as never)
    messages.push(String(e.message));
  expect(messages).toContain('permission denied for table tenants');
}

/** Log lines written to it, parsed. */
function captureLog() {
  const lines: Record<string, unknown>[] = [];
  const stream: DestinationStream = {
    write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>),
  };
  return { lines, logger: createLogger('info', stream) };
}

/** Whether backend `pid` still exists (spa_app sees its own role's sessions). */
const backendAlive = (pid: number) =>
  onFreshConnection(
    async (q) => (await q('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [pid])).length > 0,
  );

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

  it('deletes zero B rows; B data unchanged; no tenant row is deletable at all', async () => {
    const [a, b] = await twoTenants();
    const before = await snapshot(b.id);
    const beforeA = await snapshot(a.id);
    const deleted = await withTenant(a.id, (tx) =>
      tx.delete(branches).where(eq(branches.id, b.branchId)).returning(),
    );
    expect(deleted).toEqual([]);
    // No DELETE grant (S1-03g): refused for B's row and for A's own row in A's own context.
    await expectNoTenantGrant(
      withTenant(a.id, (tx) => tx.delete(tenants).where(eq(tenants.id, b.id))),
    );
    await expectNoTenantGrant(
      withTenant(a.id, (tx) => tx.delete(tenants).where(eq(tenants.id, a.id))),
    );
    expect(await snapshot(b.id)).toEqual(before);
    expect(await snapshot(a.id)).toEqual(beforeA);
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

  it('cannot insert a tenant row at all, not even under its own valid context', async () => {
    const [a, b] = await twoTenants();
    const other = uuidv7();
    const insert = (context: string, id: string) =>
      withTenant(context, (tx) =>
        tx.insert(tenants).values({ id, tenantId: id, name: 'giả mạo', slug: freshSlug() }),
      );
    // No INSERT grant (S1-03g): tenants are created as spa_platform only. Another tenant's id
    // from A, B's existing id from A, and a new id under its own context (which the policy's
    // WITH CHECK would accept) are all refused by the ACL.
    await expectNoTenantGrant(insert(a.id, other));
    await expectNoTenantGrant(insert(a.id, b.id));
    await expectNoTenantGrant(insert(other, other));
    expect((await snapshot(other)).tenants).toEqual([]);
  });

  it('cannot move its own rows to B (UPDATE tenant_id)', async () => {
    const [a, b] = await twoTenants();
    const beforeA = await snapshot(a.id);
    const beforeB = await snapshot(b.id);
    // branches keeps spa_app's table-wide UPDATE, so here the policy's WITH CHECK refuses.
    const moveBranch = withTenant(a.id, (tx) =>
      tx.update(branches).set({ tenantId: b.id }).where(eq(branches.id, a.branchId)),
    );
    const branchError = await failureOf(() => moveBranch);
    expect(errorSqlState(branchError)).toBe(RLS_VIOLATION);
    const branchMessages: string[] = [];
    for (
      let e = branchError as { message?: string; cause?: unknown } | undefined;
      e;
      e = e.cause as never
    )
      branchMessages.push(String(e.message));
    expect(branchMessages).toContain(
      'new row violates row-level security policy for table "branches"',
    );
    // tenants: spa_app may UPDATE name, settings, updated_at only (S1-04b, 0011), so the column
    // ACL refuses tenant_id before the policy is reached.
    await expectNoTenantGrant(
      withTenant(a.id, (tx) =>
        tx.update(tenants).set({ tenantId: b.id }).where(eq(tenants.id, a.id)),
      ),
    );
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

describe('withTenant: guards', () => {
  it('rejects with TX_ABORTED when fn swallows a SQL error, and commits nothing', async () => {
    const [a] = await twoTenants();
    const run = withTenant(a.id, async (tx) => {
      await tx.insert(branches).values({ tenantId: a.id, name: 'không được lưu' });
      // Duplicate primary key, caught and ignored: Postgres has aborted the transaction.
      await tx
        .insert(branches)
        .values({ id: a.branchId, tenantId: a.id, name: 'trùng' })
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

  it('keeps a committed call that set a session-level tenant, logs it and destroys the connection', async () => {
    const [a, b] = await twoTenants();
    const log = captureLog();
    openDatabase(log.logger);
    try {
      let pidA = 0;
      const result = await withTenant(a.id, async (tx) => {
        pidA = await pidOf(tx);
        await tx.update(tenants).set({ name: 'Spa A2' }).where(eq(tenants.id, a.id));
        await tx.execute(sql`SELECT set_config('app.tenant_id', ${a.id}, false)`);
        return 'saved';
      });
      // Committed under A (checked before COMMIT): an error would only invite a duplicating retry.
      expect(result).toBe('saved');
      expect((await snapshot(a.id)).tenants).toEqual([`${a.id}:Spa A2`]);
      expect(log.lines).toEqual([
        expect.objectContaining({
          level: 'error',
          msg: LOG.dbTenantContextLeaked,
          code: 'TENANT_CONTEXT_LEAKED',
        }),
      ]);
      // That connection was destroyed; the next caller (another tenant) gets a clean one.
      const next = await withTenant(b.id, async (tx) => ({
        pid: await pidOf(tx),
        own: (await tx.select({ id: branches.id }).from(branches)).map((r) => r.id),
      }));
      expect(next.own).toEqual([b.branchId]);
      expect(next.pid).not.toBe(pidA);
      await expect.poll(() => backendAlive(pidA), { timeout: 2_000 }).toBe(false);
    } finally {
      openDatabase();
    }
  });

  it('rejects TENANT_CONTEXT_LEAKED when another tenant leaks past COMMIT; logs, destroys', async () => {
    const [a, b] = await twoTenants();
    const log = captureLog();
    openDatabase(log.logger);
    try {
      let pidA = 0;
      const email = `leak-${uuidv7()}@spa.vn`;
      const run = withTenant(a.id, async (tx) => {
        pidA = await pidOf(tx);
        // Away to B at session level, a write, then back to A locally: the pre-COMMIT check sees A.
        // users has no RBAC-revision trigger on INSERT (a branch write is refused, next test).
        await tx.execute(sql`SELECT set_config('app.tenant_id', ${b.id}, false)`);
        await tx.insert(users).values({ tenantId: b.id, fullName: 'cài cắm', email });
        await tx.execute(sql`SELECT set_config('app.tenant_id', ${a.id}, true)`);
        return 'saved';
      });
      expect(await sqlState(run)).toBe('TENANT_CONTEXT_LEAKED'); // never reported as a success
      // Undetectable before COMMIT (#26 lint follow-up): the write is committed, hence the error.
      const leaked = await withTenant(b.id, (tx) =>
        tx.select({ id: users.id }).from(users).where(eq(users.email, email)),
      );
      expect(leaked).toHaveLength(1);
      expect(log.lines).toEqual([
        expect.objectContaining({ msg: LOG.dbTenantContextLeaked, code: 'TENANT_CONTEXT_LEAKED' }),
      ]);
      expect(await withTenant(a.id, pidOf)).not.toBe(pidA);
      await expect.poll(() => backendAlive(pidA), { timeout: 2_000 }).toBe(false);
    } finally {
      openDatabase();
    }
  });

  it('refuses at COMMIT a leaked write that changes RBAC data of another tenant (42501)', async () => {
    // Safety net of migration 0021 (S1-08c): the deferred RBAC-revision bump runs at COMMIT under
    // the context then in force (A), so B's revision row fails RLS and the whole write is undone.
    const [a, b] = await twoTenants();
    const run = withTenant(a.id, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', ${b.id}, false)`);
      await tx.insert(branches).values({ tenantId: b.id, name: 'cài cắm' });
      await tx.execute(sql`SELECT set_config('app.tenant_id', ${a.id}, true)`);
      return 'saved';
    });
    expect(await sqlState(run)).toBe(RLS_VIOLATION);
    expect((await snapshot(b.id)).branches).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/:cài cắm$/)]),
    );
  });

  it('destroys the connection when fn commits, sets a session-level tenant and then throws', async () => {
    const [a, b] = await twoTenants();
    let pidA = 0;
    const failure = new Error('boom');
    const run = withTenant(a.id, async (tx) => {
      pidA = await pidOf(tx);
      await tx.execute(sql`COMMIT`);
      await tx.execute(sql`SELECT set_config('app.tenant_id', ${a.id}, false)`);
      await tx.execute(sql`BEGIN`);
      throw failure;
    });
    await expect(run).rejects.toBe(failure);
    // Before #26 this connection went back to the pool and B's call failed TENANT_CONTEXT_LEAKED.
    const next = await withTenant(b.id, async (tx) => ({
      pid: await pidOf(tx),
      own: (await tx.select({ id: branches.id }).from(branches)).map((r) => r.id),
    }));
    expect(next.own).toEqual([b.branchId]);
    expect(next.pid).not.toBe(pidA);
    await expect.poll(() => backendAlive(pidA), { timeout: 2_000 }).toBe(false);
  });

  it('destroys the connection when ROLLBACK fails, keeping the original error', async () => {
    const [a] = await twoTenants();
    let pidA = 0;
    const failure = new Error('boom');
    const rollback = answerClientQuery(
      "ROLLBACK; SELECT current_setting('app.tenant_id', true) AS tenant",
      new Error('rollback failed'),
    );
    try {
      const run = withTenant(a.id, async (tx) => {
        pidA = await pidOf(tx);
        await tx.insert(branches).values({ tenantId: a.id, name: 'không được lưu' });
        throw failure;
      });
      await expect(run).rejects.toBe(failure);
    } finally {
      rollback.restore();
    }
    // Still in its transaction: reusing it would run the next caller inside A's transaction.
    expect(await withTenant(a.id, pidOf)).not.toBe(pidA);
    await expect.poll(() => backendAlive(pidA), { timeout: 2_000 }).toBe(false);
    expect((await snapshot(a.id)).branches).toEqual([`${a.branchId}:Spa A - CS1`]);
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

  it('guards tx.query, tx.with and tx._ too: usable inside, TX_SETTLED without SQL after', async () => {
    const [a] = await twoTenants();
    let stale: (() => unknown)[] = [];
    const inside = await withTenant(a.id, async (tx) => {
      const own = tx.$with('own').as(tx.select({ id: branches.id }).from(branches));
      // Built inside, never awaited there: before #26 these reached the driver after settling.
      const pending = [tx.query.branches.findMany(), tx.with(own).select().from(own)];
      const internals = tx as unknown as { _: { session: { execute: (q: unknown) => unknown } } };
      stale = [
        ...pending.map((p) => () => p),
        () => tx.query.branches.findMany(),
        () => tx.query.branches.findFirst({ where: eq(branches.tenantId, a.id) }),
        () => tx.with(own).select().from(own),
        () => tx.$with('again'),
        () => internals._.session.execute(sql`SELECT 1`),
      ];
      return {
        relational: (await tx.query.branches.findMany()).map((r) => r.id),
        cte: (await tx.with(own).select().from(own)).map((r) => r.id),
      };
    });
    expect(inside).toEqual({ relational: [a.branchId], cte: [a.branchId] });
    for (const run of stale) {
      const error = await failureOf(run);
      expect(error).toBeInstanceOf(DbAccessError);
      expect(error).toMatchObject({ code: 'TX_SETTLED' });
      expect(String((error as Error).message)).not.toMatch(/select|params|branches|[0-9a-f]{8}-/i);
      expect((error as { cause?: unknown }).cause).toBeUndefined();
    }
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
    // More attempts than the pool size (10): a leaked slot would make a later call wait for a free
    // connection and fail with pg-pool's acquire timeout (5 s) instead of the backend's own error.
    for (let i = 0; i < poolMax() + 2; i++) {
      const started = performance.now();
      const error = await failureOf(() =>
        withTenant(a.id, (tx) => tx.execute(sql`SELECT pg_terminate_backend(pg_backend_pid())`)),
      );
      expect(errorSqlState(error)).toBe('57P01'); // admin_shutdown: the backend died, no timeout
      expect(String((error as Error).message)).not.toMatch(/timeout/i);
      expect(performance.now() - started).toBeLessThan(POOL_SETTINGS.connectionTimeoutMillis);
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
    const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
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

describe('pool configuration (#30, #26, #62)', () => {
  /** spa_app settings in ApiDatabaseConfig form (password as a function), from the test env. */
  const validated = () => {
    const { password, ...location } = loadAppDatabaseConfig();
    return { ...location, password: () => password };
  };

  it('connects with the configuration given to openDatabase, not DB_* of the process', async () => {
    vi.resetModules();
    const fresh = await import('../../src/platform/db/index.js');
    const count = (tx: Tx) => tx.select().from(tenants);
    try {
      fresh.openDatabase(undefined, { ...validated(), password: () => 'not-the-password' });
      expect(await sqlState(fresh.withTenant(uuidv7(), count))).toBe('28P01'); // auth failed
      await fresh.closeDatabase();
      fresh.openDatabase(undefined, validated());
      expect(await fresh.withTenant(uuidv7(), count)).toEqual([]);
    } finally {
      await fresh.closeDatabase();
    }
  });

  it('refuses another configuration while the pools are open (DB_CONFIG_CONFLICT)', async () => {
    vi.resetModules();
    const fresh = await import('../../src/platform/db/index.js');
    const config = validated();
    try {
      fresh.openDatabase(undefined, config);
      expect(await fresh.withTenant(uuidv7(), async () => 1)).toBe(1); // the pool is open
      fresh.openDatabase(undefined, { ...config }); // same settings: allowed
      fresh.openDatabase(); // DB_* of the process: the same settings here, allowed
      const others = [
        { ...config, poolMax: 3 },
        { ...config, port: 1 },
        { ...config, password: () => 'another' },
      ];
      for (const other of others) {
        expect(() => fresh.openDatabase(undefined, other)).toThrow(
          expect.objectContaining({ code: 'DB_CONFIG_CONFLICT' }),
        );
      }
      await fresh.closeDatabase();
      fresh.openDatabase(undefined, { ...config, poolMax: 3 }); // after closing: allowed
      expect(fresh.poolMax()).toBe(3);
    } finally {
      await fresh.closeDatabase();
    }
  });

  it('the Nest app opens the pool with its validated ApiConfig.database', async () => {
    vi.resetModules();
    const { createApp } = await import('../../src/app.module.js');
    const { loadApiConfig } = await import('../../src/platform/config/config.module.js');
    const fresh = await import('../../src/platform/db/index.js');
    // The process env still holds the right password: only the config's reaches the pool.
    const config = loadApiConfig({ ...process.env, NODE_ENV: 'test', DB_PASSWORD: 'wrong-one' });
    const app = await createApp(config, createLogger('silent'));
    await app.init();
    try {
      expect(await sqlState(fresh.withTenant(uuidv7(), async () => 1))).toBe('28P01');
    } finally {
      await app.close();
    }
  });

  it('sizes the pool from poolMax, and ping ignores waiters of a pool closed meanwhile', async () => {
    vi.resetModules();
    const fresh = await import('../../src/platform/db/index.js');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = 0;
    let second = false;
    fresh.openDatabase(undefined, { ...validated(), poolMax: 1 });
    expect(fresh.poolMax()).toBe(1);
    const holder = fresh.withTenant(uuidv7(), async () => {
      held++;
      await gate;
    });
    await expect.poll(() => held, { timeout: 2_000 }).toBe(1);
    expect(fresh.poolMax()).toBe(1); // the open pool's own size
    const waiter = fresh
      .withTenant(uuidv7(), async () => {
        second = true;
      })
      .catch(() => 'rejected');
    // One connection only: the second call waits (it would run at once with the default 10).
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(second).toBe(false);
    await expect(fresh.ping(150)).rejects.toThrow(); // saturated: one call waited the deadline
    // Close (the old pool's waiter is still queued) and reopen: the new pool has no waiter.
    const closing = fresh.closeDatabase();
    fresh.openDatabase(undefined, validated());
    try {
      await expect(fresh.ping(1_000)).resolves.toBeUndefined();
    } finally {
      release();
      await holder;
      await waiter;
      await closing;
      await fresh.closeDatabase();
    }
  }, 15_000);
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
  // (TENANT_CONTEXT_LEAKED) unless it is unset or empty; every end of a transaction destroys a
  // connection that keeps one (withTenant: guards). The raw same-connection sequence after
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
