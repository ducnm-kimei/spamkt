// RBAC lock order (S1-08c; migrations 0021 "LOCK ORDER" and 0022, owner decision 2a on #236,
// #244). Two multi-statement RBAC transactions of one tenant: T1 changes a grant, then removes
// assignment Y; T2 removes the same assignment Y. Under 0021 alone the statement bump took the
// revision row only after each statement locked its own rows, so without lockRbacRevision T1
// (holds the revision row, wants Y) and T2 (holds Y, wants the revision row) deadlocked (40P01).
// Since 0022 the BEFORE ... FOR EACH STATEMENT trigger rbac_revision_lock takes the revision row
// before the statement locks Y, so T2 waits there and both commit, with or without the helper.
// Barriers make the overlap deterministic: T1 runs its second statement only once T2 is seen
// waiting on T1.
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
  it('without lockRbacRevision, the statement triggers order the locks: both commit', async () => {
    const { t, results } = await race(false);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const left = await withTenant(t.tenantId, (tx) =>
      tx.select().from(userBranchRoles).where(eq(userBranchRoles.id, t.assignment)),
    );
    expect(left).toEqual([]);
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

  it('needs a tenant transaction: fails closed and never locks another tenant', async () => {
    const other = await createTestTenant('Spa lock other');
    const before = await withTenant(other, (tx) => lockRbacRevision(tx)); // B has a row
    const tenantId = await createTestTenant('Spa lock no context');
    let otherLockable: unknown;
    const run = withTenant(tenantId, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
      try {
        return await lockRbacRevision(tx);
      } catch (error) {
        // Still inside the failed transaction (locks held until ROLLBACK): B's row is free.
        otherLockable = await onFreshConnection(async (q) => {
          await q('BEGIN');
          await q(`SELECT set_config('app.tenant_id', $1, true)`, [other]);
          const [row] = await q('SELECT revision::text FROM rbac_revisions FOR UPDATE NOWAIT');
          await q('ROLLBACK');
          return Number(row?.revision);
        });
        throw error;
      }
    });
    expect(await sqlState(run)).toBe('42501');
    expect(otherLockable).toBe(before);
    expect(await withTenant(tenantId, (tx) => tx.select().from(rbacRevisions))).toEqual([]);
    // app.tenant_id never defined on the session: the same function lockRbacRevision runs, 42704.
    const never = onFreshConnection((q) => q('SELECT public.rbac_revision_lock_current()'));
    expect(await sqlState(never)).toBe('42704');
  });

  /**
   * Unique-index hazard (0022 locks roles INSERT/UPDATE and branches UPDATE OF name): `holder`
   * takes the revision row first (a grant change), then `racer` runs `racerSteps` (a unique key
   * write, then an RBAC statement). Once racer is seen waiting on holder, holder writes the same
   * key. With the lock triggers racer waits before its key write, holder commits and racer fails
   * 23505; without them racer holds the key while waiting on the revision row and holder waits on
   * the key: 40P01.
   */
  async function uniqueKeyRace(
    name: string,
    holderKeyWrite: (tx: Tx, t: Awaited<ReturnType<typeof rbacTenant>>) => Promise<unknown>,
    racerSteps: (tx: Tx, t: Awaited<ReturnType<typeof rbacTenant>>) => Promise<unknown>,
  ) {
    const t = await rbacTenant(name);
    let holding!: (pid: number) => void;
    const first = new Promise<number>((resolve) => (holding = resolve));
    let racerStarted!: (pid: number) => void;
    const racer = new Promise<number>((resolve) => (racerStarted = resolve));
    const holder = withTenant(t.tenantId, async (tx) => {
      const own = await pidOf(tx);
      await tx
        .update(rolePermissions)
        .set({ scope: 'all' })
        .where(eq(rolePermissions.roleId, t.role)); // takes the revision row
      holding(own);
      await untilBlocked(await racer, own);
      await holderKeyWrite(tx, t);
    });
    const other = withTenant(t.tenantId, async (tx) => {
      await first;
      racerStarted(await pidOf(tx));
      await racerSteps(tx, t);
    });
    const [h, r] = await Promise.allSettled([holder, other]);
    expect(h.status).toBe('fulfilled');
    expect(r.status).toBe('rejected');
    expect(errorSqlState((r as PromiseRejectedResult).reason)).toBe('23505');
  }

  it('a role insert takes the revision row first: no deadlock with a role rename (23505, not 40P01)', async () => {
    const newRole = uuidv7();
    await uniqueKeyRace(
      'Spa role insert',
      (tx, t) => tx.update(roles).set({ name: 'A' }).where(eq(roles.id, t.role)),
      async (tx, t) => {
        await tx.insert(roles).values({ id: newRole, tenantId: t.tenantId, name: 'A' });
        await tx.insert(rolePermissions).values({
          tenantId: t.tenantId,
          roleId: newRole,
          permissionKey: 'chat.view',
          scope: 'own',
        });
      },
    );
  }, 20_000);

  it('a branch rename takes the revision row first: no deadlock with a branch insert (23505, not 40P01)', async () => {
    await uniqueKeyRace(
      'Spa branch rename',
      (tx, t) => tx.insert(branches).values({ tenantId: t.tenantId, name: 'X' }),
      async (tx, t) => {
        await tx.update(branches).set({ name: 'X' }).where(eq(branches.id, t.branch));
        await tx.delete(userBranchRoles).where(eq(userBranchRoles.id, t.assignment));
      },
    );
  }, 20_000);
});
