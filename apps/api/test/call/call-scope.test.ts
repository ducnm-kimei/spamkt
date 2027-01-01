// S36-01a: who sees which call (permissions.md §2, call.answer: owner `all`, Quản lý `branch`), on
// real provisioned tenants and the grants of the database. CLAUDE.md invariants 1 and 2.
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { calls, userBranchRoles } from '../../src/db/schema/index.js';
import { callScopeWhere } from '../../src/modules/call/call-scope.js';
import { loadEffectivePermissions } from '../../src/modules/rbac/permissions.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import {
  addCustomer,
  addRoleHolder,
  addRoleWithGrants,
  addStaff,
  buildWorld,
  type TenantWorld,
  type World,
} from '../support/permission-world.js';

let w: World;
let callQ1: string;
let callQ3: string;
let callB: string;

async function addCall(t: TenantWorld, branchId: string): Promise<string> {
  const customerId = await addCustomer(t);
  const id = uuidv7();
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO calls (id, tenant_id, branch_id, customer_id, direction, status)
      VALUES (${id}, ${t.tenantId}, ${branchId}, ${customerId}, 'inbound', 'ringing')`),
  );
  return id;
}

/** The calls of tenant A `userId` sees, with the permissions stored in the database now. */
const visible = (userId: string, id?: string): Promise<string[]> =>
  withTenant(w.a.tenantId, async (tx) => {
    const loaded = await loadEffectivePermissions(tx, userId);
    if (loaded === undefined) throw new Error('FIXTURE_USER_MISSING');
    const rows = await tx
      .select({ id: calls.id })
      .from(calls)
      .where(
        and(
          callScopeWhere(loaded.effective, userId),
          id === undefined ? undefined : eq(calls.id, id),
        ),
      );
    return rows.map((r) => r.id).sort();
  });

const actor = (key: string): string => {
  const found = w.actors.find((a) => a.key === key);
  if (found === undefined) throw new Error(`no actor ${key}`);
  return found.userId;
};

beforeAll(async () => {
  w = await buildWorld(() => {});
  callQ1 = await addCall(w.a, w.a.q1);
  callQ3 = await addCall(w.a, w.a.q3);
  callB = await addCall(w.b, w.b.q1);
}, 120_000);
afterAll(closeDatabase);

describe('callScopeWhere', () => {
  it('the owner sees the calls of every branch, never those of another tenant', async () => {
    expect(await visible(actor('owner'))).toEqual([callQ1, callQ3].sort());
    expect(await visible(actor('owner'), callB)).toEqual([]);
  });

  it("the manager of one branch sees that branch's calls only, also by id", async () => {
    expect(await visible(actor('manager'))).toEqual([callQ1]);
    expect(await visible(actor('manager'), callQ1)).toEqual([callQ1]);
    expect(await visible(actor('manager'), callQ3)).toEqual([]);
  });

  it.each(['sale', 'doctor', 'technician', 'custom'])(
    '%s has no call.answer: none',
    async (key) => {
      expect(await visible(actor(key))).toEqual([]);
    },
  );

  it('a custom role with call.answer at branch sees the calls of its branch only', async () => {
    const roleId = await addRoleWithGrants(w.a, [{ permission: 'call.answer', scope: 'branch' }]);
    const userId = await addRoleHolder(w.a, roleId, 'q3');
    expect(await visible(userId)).toEqual([callQ3]);
  });

  it('a manager whose assignment is removed sees none', async () => {
    const userId = await addStaff(w.a, [{ loc: 'q1', role: 'manager' }]);
    expect(await visible(userId)).toEqual([callQ1]);
    await withTenant(w.a.tenantId, (tx) =>
      tx.delete(userBranchRoles).where(eq(userBranchRoles.userId, userId)),
    );
    expect(await visible(userId)).toEqual([]);
  });
});
