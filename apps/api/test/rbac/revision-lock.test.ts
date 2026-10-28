// lockRbacRevision (S1-08c; migration 0021 "LOCK ORDER", owner decision 2a on #236). Two
// multi-statement RBAC transactions of one tenant: T1 changes a grant, then removes assignment Y;
// T2 removes the same assignment Y. Without the helper the statement bump takes the revision row
// only after each statement locked its own rows, so T1 (holds the revision row, wants Y) and T2
// (holds Y, wants the revision row) deadlock: one aborts with 40P01. With lockRbacRevision first,
// T2 waits at the revision row before it locks Y, and both commit. Barriers make the overlap
// deterministic: T1 runs its second statement only once T2 is seen waiting on T1.
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  rbacRevisions,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { errorSqlState, onFreshConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

/** A tenant with a custom role X (one grant) assigned to a user at a branch (assignment Y). */
async function rbacTenant(name: string) {
  const tenantId = await createTestTenant(name);
  const ids = { tenantId, user: uuidv7(), branch: uuidv7(), role: uuidv7(), assignment: uuidv7() };
  await withTenant(tenantId, async (tx) => {
    await tx
      .insert(users)
      .values({ id: ids.user, tenantId, fullName: 'Lan', email: 'lan@spa.vn', status: 'active' });
    await tx.insert(branches).values({ id: ids.branch, tenantId, name: `${name} CS1` });
    await tx.insert(roles).values({ id: ids.role, tenantId, name: 'Lễ tân' });
    await tx
      .insert(rolePermissions)
      .values({ tenantId, roleId: ids.role, permissionKey: 'chat.view', scope: 'branch' });
    await tx.insert(userBranchRoles).values({
      id: ids.assignment,
      tenantId,
      userId: ids.user,
      branchId: ids.branch,
      roleId: ids.role,
    });
  });
  return ids;
}

const pidOf = async (tx: Tx) =>
  (await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;

/** Waits (bounded) until backend `waiter` is blocked by backend `holder`. */
async function untilBlocked(waiter: number, holder: number) {
  for (const deadline = Date.now() + 10_000; ;) {
    const blocked = await onFreshConnection(async (q) => {
      const [row] = await q('SELECT $2::int = ANY (pg_blocking_pids($1)) AS blocked', [
        waiter,
        holder,
      ]);
      return row?.blocked === true;
    });
    if (blocked) return;
    if (Date.now() > deadline) throw new Error('the second transaction never waited on the first');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Runs the T1 / T2 scenario, with or without lockRbacRevision as each transaction's first step. */
async function race(withLock: boolean) {
  const t = await rbacTenant(withLock ? 'Spa lock' : 'Spa no lock');
  const changeGrant = (tx: Tx) =>
    tx
      .update(rolePermissions)
      .set({ scope: 'all' })
      .where(
        and(eq(rolePermissions.roleId, t.role), eq(rolePermissions.permissionKey, 'chat.view')),
      );
  const removeY = (tx: Tx) =>
    tx.delete(userBranchRoles).where(eq(userBranchRoles.id, t.assignment));
  let firstStarted!: (pid: number) => void;
  const first = new Promise<number>((resolve) => (firstStarted = resolve));
  let secondStarted!: (pid: number) => void;
  const second = new Promise<number>((resolve) => (secondStarted = resolve));
  const t1 = withTenant(t.tenantId, async (tx) => {
    const own = await pidOf(tx);
    if (withLock) await lockRbacRevision(tx);
    await changeGrant(tx); // without the helper: its bump takes the revision row here
    firstStarted(own);
    await untilBlocked(await second, own);
    await removeY(tx);
  });
  const t2 = withTenant(t.tenantId, async (tx) => {
    await first;
    secondStarted(await pidOf(tx));
    if (withLock) await lockRbacRevision(tx); // waits here, before touching Y
    await removeY(tx); // without the helper: locks Y, then its bump waits on T1
  });
  return { t, results: await Promise.allSettled([t1, t2]) };
}

describe('lockRbacRevision', () => {
  it('control: without it, two multi-statement RBAC transactions deadlock (40P01)', async () => {
    const { results } = await race(false);
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(failed).toHaveLength(1);
    expect(errorSqlState(failed[0]!.reason)).toBe('40P01');
  }, 20_000);

  it('taken first by both, the same transactions serialize and both commit', async () => {
    const { t, results } = await race(true);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const left = await withTenant(t.tenantId, (tx) =>
      tx.select().from(userBranchRoles).where(eq(userBranchRoles.id, t.assignment)),
    );
    expect(left).toEqual([]);
  }, 20_000);

  it('creates the row for a tenant without one, and leaves an existing revision as is', async () => {
    const tenantId = await createTestTenant('Spa lock first');
    const [created, again] = await withTenant(tenantId, async (tx) => [
      await lockRbacRevision(tx),
      await lockRbacRevision(tx),
    ]);
    expect(created).toBeGreaterThan(0);
    expect(again).toBe(created);
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(rbacRevisions));
    expect(row?.revision).toBe(created);
  });

  it('needs a tenant transaction: without app.tenant_id it fails, never locks another tenant', async () => {
    const run = onFreshConnection((q) =>
      q(
        `SELECT revision FROM rbac_revisions WHERE tenant_id = current_setting('app.tenant_id')::uuid FOR UPDATE`,
      ),
    );
    expect(['42704', '22P02']).toContain(await sqlState(run));
  });
});
