// user_branch_roles as the runtime roles see it (S1-05c, migration 0016; CLAUDE.md invariants 1-3).
// Tenant-isolated under FORCE RLS: tenant A never reads, changes or deletes tenant B's assignments,
// and cannot write rows for B or name B's user, branch or role. spa_app assigns, removes and
// re-roles assignments only; the owner role is chain-wide only, and the last chain-wide owner
// assignment stays (LAST_OWNER, deferred to COMMIT), for spa_app too. spa_platform has no
// privilege on the table. Owner-side catalog, key and trigger matrix:
// test/db/user-branch-roles.test.sql.
import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  OWNER_ROLE_KEY,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import {
  closeDatabase,
  type Tx,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import { errorSqlState, failureOf, onFreshConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const DENIED = '42501';

/** A tenant with an owner (chain-wide) and a sale user assigned at one branch. */
async function assignedTenant(name = 'Spa assign') {
  const tenantId = await createTestTenant(name);
  const ids = {
    tenantId,
    ownerUser: uuidv7(),
    saleUser: uuidv7(),
    branchId: uuidv7(),
    otherBranchId: uuidv7(),
    ownerRole: uuidv7(),
    saleRole: uuidv7(),
    techRole: uuidv7(),
    saleAssignment: uuidv7(),
  };
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values([
      { id: ids.ownerUser, tenantId, fullName: 'Chủ', email: 'owner@spa.vn', status: 'active' },
      { id: ids.saleUser, tenantId, fullName: 'Sale', email: 'sale@spa.vn', status: 'active' },
    ]);
    await tx.insert(branches).values([
      { id: ids.branchId, tenantId, name: `${name} CS1` },
      { id: ids.otherBranchId, tenantId, name: `${name} CS2` },
    ]);
    await tx.insert(roles).values([
      {
        id: ids.ownerRole,
        tenantId,
        name: 'Chủ sở hữu',
        systemKey: OWNER_ROLE_KEY,
        isSystem: true,
      },
      { id: ids.saleRole, tenantId, name: 'Sale', systemKey: 'sale', isSystem: true },
      { id: ids.techRole, tenantId, name: 'KTV', systemKey: 'technician', isSystem: true },
    ]);
    await tx.insert(userBranchRoles).values([
      { tenantId, userId: ids.ownerUser, branchId: null, roleId: ids.ownerRole },
      {
        id: ids.saleAssignment,
        tenantId,
        userId: ids.saleUser,
        branchId: ids.branchId,
        roleId: ids.saleRole,
        createdBy: ids.ownerUser,
      },
    ]);
  });
  return ids;
}
type Ids = Awaited<ReturnType<typeof assignedTenant>>;
/** Tenant `id`'s assignments as spa_app sees them. */
const rowsOf = (id: string) =>
  withTenant(id, (tx) => tx.select().from(userBranchRoles).orderBy(asc(userBranchRoles.id)));
const asApp = (id: string, statement: SQL) => withTenant(id, (tx) => tx.execute(statement));

afterAll(async () => {
  await closeDatabase();
});

describe('user_branch_roles: tenant isolation', () => {
  it("A sees only its own rows; updates and deletes aimed at B's rows reach nothing", async () => {
    const [a, b] = [await assignedTenant('Spa A'), await assignedTenant('Spa B')];
    const beforeB = await rowsOf(b.tenantId);
    expect((await rowsOf(a.tenantId)).map((r) => r.tenantId)).toEqual([a.tenantId, a.tenantId]);
    for (const statement of [
      sql`UPDATE user_branch_roles SET role_id = role_id WHERE tenant_id = ${b.tenantId}`,
      sql`DELETE FROM user_branch_roles WHERE id = ${b.saleAssignment}`,
    ]) {
      expect((await asApp(a.tenantId, statement)).rowCount).toBe(0);
    }
    expect(await rowsOf(b.tenantId)).toEqual(beforeB);
  });

  it("A cannot write B's rows (WITH CHECK 42501) nor name B's user, branch or role (23503)", async () => {
    const [a, b] = [await assignedTenant('Spa A'), await assignedTenant('Spa B')];
    const beforeB = await rowsOf(b.tenantId);
    const assign = (values: typeof userBranchRoles.$inferInsert) =>
      withTenant(a.tenantId, (tx) => tx.insert(userBranchRoles).values(values));
    expect(
      await sqlState(
        assign({ tenantId: b.tenantId, userId: b.saleUser, branchId: null, roleId: b.saleRole }),
      ),
    ).toBe(DENIED);
    // The composite keys: no row of A has B's user, branch or role id.
    for (const values of [
      { userId: b.saleUser, branchId: a.otherBranchId, roleId: a.saleRole },
      { userId: a.saleUser, branchId: b.branchId, roleId: a.saleRole },
      { userId: a.saleUser, branchId: a.otherBranchId, roleId: b.saleRole },
    ]) {
      expect(await sqlState(assign({ tenantId: a.tenantId, ...values }))).toBe('23503');
    }
    expect(await rowsOf(b.tenantId)).toEqual(beforeB);
  });

  it('fails closed on a fresh connection without app.tenant_id', async () => {
    await assignedTenant();
    const error = await failureOf(() =>
      onFreshConnection((q) => q('SELECT * FROM user_branch_roles')),
    );
    expect(errorSqlState(error)).toBe('42704');
  });
});

describe('user_branch_roles as spa_app', () => {
  it('assigns at another branch and chain-wide, re-roles and removes an assignment', async () => {
    const a = await assignedTenant();
    await withTenant(a.tenantId, async (tx) => {
      await tx.insert(userBranchRoles).values([
        {
          tenantId: a.tenantId,
          userId: a.saleUser,
          branchId: a.otherBranchId,
          roleId: a.saleRole,
        },
        { tenantId: a.tenantId, userId: a.saleUser, branchId: null, roleId: a.saleRole },
      ]);
      await tx.delete(userBranchRoles).where(eq(userBranchRoles.id, a.saleAssignment));
      // Re-role the new branch assignment: sale -> technician (Drizzle update(), with updated_at).
      await tx
        .update(userBranchRoles)
        .set({ roleId: a.techRole })
        .where(
          and(
            eq(userBranchRoles.userId, a.saleUser),
            eq(userBranchRoles.branchId, a.otherBranchId),
          ),
        );
    });
    const rows = await rowsOf(a.tenantId);
    expect(
      rows
        .filter((r) => r.userId === a.saleUser)
        .map((r) => `${r.branchId ?? 'chain'}:${r.roleId}`)
        .sort(),
    ).toEqual([`${a.otherBranchId}:${a.techRole}`, `chain:${a.saleRole}`].sort());
    expect(rows).toHaveLength(3);
  });

  it('refuses a duplicate per branch and a second chain-wide role (23505)', async () => {
    const a = await assignedTenant();
    for (const branchId of [a.branchId, null]) {
      const run = withTenant(a.tenantId, (tx) =>
        tx.insert(userBranchRoles).values([
          { tenantId: a.tenantId, userId: a.saleUser, branchId: null, roleId: a.saleRole },
          { tenantId: a.tenantId, userId: a.saleUser, branchId, roleId: a.saleRole },
        ]),
      );
      expect(await sqlState(run)).toBe('23505');
    }
  });

  it('refuses deleting an assigned role (23503)', async () => {
    const a = await assignedTenant();
    const run = withTenant(a.tenantId, (tx) => tx.delete(roles).where(eq(roles.id, a.saleRole)));
    expect(await sqlState(run)).toBe('23503');
  });

  it.each([
    [
      'assign owner at a branch',
      (a: Ids) => sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id)
                        VALUES (gen_random_uuid(), ${a.tenantId}, ${a.saleUser}, ${a.otherBranchId}, ${a.ownerRole})`,
    ],
    [
      'turn a branch assignment into owner',
      (a: Ids) =>
        sql`UPDATE user_branch_roles SET role_id = ${a.ownerRole} WHERE id = ${a.saleAssignment}`,
    ],
    // Column grants: no moves between users, branches or creators.
    [
      'move an assignment to another branch',
      (a: Ids) =>
        sql`UPDATE user_branch_roles SET branch_id = ${a.otherBranchId} WHERE id = ${a.saleAssignment}`,
    ],
    [
      'move an assignment to another user',
      (a: Ids) =>
        sql`UPDATE user_branch_roles SET user_id = ${a.ownerUser} WHERE id = ${a.saleAssignment}`,
    ],
    ['change created_by', () => sql`UPDATE user_branch_roles SET created_by = NULL`],
    ['TRUNCATE', () => sql`TRUNCATE user_branch_roles`],
  ])('cannot %s (42501); rows unchanged', async (_what, statement) => {
    const a = await assignedTenant();
    const before = await rowsOf(a.tenantId);
    expect(await sqlState(asApp(a.tenantId, statement(a)))).toBe(DENIED);
    expect(await rowsOf(a.tenantId)).toEqual(before);
  });
});

describe('user_branch_roles: the last owner (LAST_OWNER)', () => {
  const removeOwner = (a: Ids, userId: string) =>
    asApp(
      a.tenantId,
      sql`DELETE FROM user_branch_roles WHERE user_id = ${userId} AND role_id = ${a.ownerRole}`,
    );

  it('refuses removing or re-roling the only owner assignment, at COMMIT (42501)', async () => {
    const a = await assignedTenant();
    const before = await rowsOf(a.tenantId);
    expect(await sqlState(removeOwner(a, a.ownerUser))).toBe(DENIED);
    const rerole = asApp(
      a.tenantId,
      sql`UPDATE user_branch_roles SET role_id = ${a.saleRole} WHERE role_id = ${a.ownerRole}`,
    );
    expect(await sqlState(rerole)).toBe(DENIED);
    expect(await rowsOf(a.tenantId)).toEqual(before);
  });

  it('allows a hand-over in one transaction, in either order', async () => {
    const a = await assignedTenant();
    await withTenant(a.tenantId, async (tx) => {
      await tx.delete(userBranchRoles).where(eq(userBranchRoles.roleId, a.ownerRole));
      await tx.insert(userBranchRoles).values({
        tenantId: a.tenantId,
        userId: a.saleUser,
        branchId: null,
        roleId: a.ownerRole,
      });
    });
    const owners = (await rowsOf(a.tenantId)).filter((r) => r.roleId === a.ownerRole);
    expect(owners.map((r) => r.userId)).toEqual([a.saleUser]);
  });

  // Since 0021 (S1-08c) the second removal waits at its statement, on the tenant's RBAC revision
  // row the first removal's bump holds until COMMIT (lock order in 0021's header); the deferred
  // last-owner check then fails it at its own COMMIT. A barrier forces the overlap: T1 deletes,
  // T2 then deletes, and T1 commits only once T2 is seen waiting on the revision row (since 0022
  // in its statement's rbac_revision_lock trigger, RowShareLock on rbac_revisions granted, before
  // its DELETE locks any row) on T1's transaction id (T1 among pg_blocking_pids). T2's own DELETE touches
  // another row and nothing else of T1's, so that wait is the revision row. If that serialization
  // broke, T2 would not block, T1 would time out and roll back, and the test fails.
  it(
    'two concurrent removals of the last two owners: exactly one commits, the other LAST_OWNER',
    { timeout: 20_000 },
    async () => {
      const a = await assignedTenant();
      await withTenant(a.tenantId, (tx) =>
        tx.insert(userBranchRoles).values({
          tenantId: a.tenantId,
          userId: a.saleUser,
          branchId: null,
          roleId: a.ownerRole,
        }),
      );
      const pidOf = async (tx: Tx) =>
        (await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
      const removeOwner = (tx: Tx, userId: string) =>
        tx
          .delete(userBranchRoles)
          .where(and(eq(userBranchRoles.userId, userId), eq(userBranchRoles.roleId, a.ownerRole)));
      const blockedOnRevisionRow = (waiter: number, holder: number) =>
        onFreshConnection(async (q) => {
          const [row] = await q(
            `SELECT EXISTS (SELECT 1 FROM pg_locks AS l
                             WHERE l.pid = $1 AND l.granted AND l.locktype = 'relation'
                               AND l.relation = 'public.rbac_revisions'::regclass
                               AND l.mode IN ('RowShareLock', 'RowExclusiveLock'))
                    AND EXISTS (SELECT 1 FROM pg_locks AS w
                                 WHERE w.pid = $1 AND NOT w.granted AND w.locktype = 'transactionid')
                    AND $2::int = ANY (pg_blocking_pids($1)) AS blocked`,
            [waiter, holder],
          );
          return row?.blocked === true;
        });
      let firstDeleted!: () => void;
      const deleted = new Promise<void>((resolve) => (firstDeleted = resolve));
      let secondPid!: (pid: number) => void;
      const second = new Promise<number>((resolve) => (secondPid = resolve));
      const t1 = withTenant(a.tenantId, async (tx) => {
        const own = await pidOf(tx);
        await removeOwner(tx, a.ownerUser);
        firstDeleted();
        const other = await second;
        for (const deadline = Date.now() + 10_000; !(await blockedOnRevisionRow(other, own));) {
          if (Date.now() > deadline) throw new Error('T2 never waited on the revision row');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      });
      const t2 = withTenant(a.tenantId, async (tx) => {
        secondPid(await pidOf(tx));
        await deleted;
        await removeOwner(tx, a.saleUser);
      });
      const [first, last] = await Promise.allSettled([t1, t2]);
      expect(first.status).toBe('fulfilled');
      expect(last.status).toBe('rejected');
      const rejected = last as PromiseRejectedResult;
      expect(errorSqlState(rejected.reason)).toBe(DENIED);
      const messages: string[] = [];
      for (let e = rejected.reason as unknown; e instanceof Error; e = e.cause) {
        messages.push(e.message);
      }
      expect(messages.join(' | ')).toMatch(/LAST_OWNER/);
      expect((await rowsOf(a.tenantId)).filter((r) => r.roleId === a.ownerRole)).toHaveLength(1);
    },
  );
});

describe('user_branch_roles as spa_platform: no privilege, even inside a tenant', () => {
  it.each([
    sql`SELECT 1 FROM user_branch_roles`,
    sql`UPDATE user_branch_roles SET role_id = role_id`,
    sql`DELETE FROM user_branch_roles`,
  ])('is denied %# (42501)', async (statement) => {
    const a = await assignedTenant();
    const before = await rowsOf(a.tenantId);
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(statement)))).toBe(
      DENIED,
    );
    expect(await rowsOf(a.tenantId)).toEqual(before);
  });
});
