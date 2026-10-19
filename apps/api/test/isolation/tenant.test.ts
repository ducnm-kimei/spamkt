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
  TenantContextError,
  withTenant,
  type Tx,
} from '../../src/platform/db/index.js';
import {
  errorSqlState,
  onFreshConnection,
  probeAfterPooledTenantTx,
  sqlState,
} from '../../src/platform/db/test-support.js';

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

afterEach(async () => {
  for (const id of created.splice(0)) {
    await withTenant(id, async (tx) => {
      await tx.delete(branches).where(eq(branches.tenantId, id));
      await tx.delete(tenants).where(eq(tenants.id, id));
    });
  }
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
    // Break the DB configuration: if withTenant reached the pool it would fail differently.
    await closeDatabase();
    vi.stubEnv('DB_USER', 'not_spa_app');
    try {
      const fn = vi.fn<(tx: Tx) => Promise<string>>(async () => 'ran');
      const run = withTenant(value as string, fn);
      await expect(run).rejects.toBeInstanceOf(TenantContextError);
      await expect(run).rejects.toMatchObject({ code: 'TENANT_ID_INVALID' });
      expect(fn).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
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

  it.each([
    ['commit', async () => undefined],
    ['rollback', async () => Promise.reject(new Error('rollback'))],
    ['SQL error', (tx: Tx) => tx.execute(sql`SELECT 1/0`)],
  ])('a pooled connection reused after %s has no tenant', async (kind, fn) => {
    const [a] = await twoTenants();
    const { txError, probe, sameBackend } = await probeAfterPooledTenantTx(
      a.id,
      async (tx) => {
        await tx.select().from(branches);
        await fn(tx);
      },
      (q) => sqlState(q('SELECT count(*) FROM branches')),
    );
    expect(Boolean(txError)).toBe(kind !== 'commit');
    expect(sameBackend).toBe(true);
    // The setting outlives SET LOCAL as an empty string: the uuid cast fails (22P02).
    expect(probe).toBe('22P02');
  });
});
