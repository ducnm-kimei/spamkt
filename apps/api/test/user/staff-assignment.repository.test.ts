// Staff assignment authorization and diff (S1-13d) against the real schema as spa_app under RLS:
// the four authorization cases, escalation, owner protection, as-if-active targets, scoped
// replacement and tenant isolation.
import { v7 as uuidv7 } from 'uuid';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { loadEffectivePermissions } from '../../src/modules/rbac/permissions.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import {
  applyAssignmentDiff,
  type Assignment,
  authorizeAssignments,
} from '../../src/modules/user/staff-assignment.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

async function fixture() {
  const tenantId = await createTestTenant('Spa staff assignment');
  const [b1, b2, b3] = [uuidv7(), uuidv7(), uuidv7()].sort() as [string, string, string];
  const keys = [
    'mgr',
    'sale',
    'both',
    'peer',
    'owner',
    'invOwner',
    'disOwner',
    'invStrong',
    'disStrong',
    'chain',
    'archived',
    'none',
    'invalidGrant',
    'disMixed',
  ];
  const ids = Object.fromEntries(keys.map((k) => [k, uuidv7()])) as Record<string, string>;
  const exportRole = uuidv7();
  const light = uuidv7();
  const invalidRole = uuidv7();
  const mixedRole = uuidv7();
  const status = {
    invOwner: 'invited',
    invStrong: 'invited',
    disOwner: 'disabled',
    disStrong: 'disabled',
    disMixed: 'disabled',
  } as Record<string, 'invited' | 'disabled'>;
  const sys = await withTenant(tenantId, async (tx) => {
    const s = await seedSystemRoles(tx, tenantId);
    await tx
      .insert(branches)
      .values([b1, b2, b3].map((id, i) => ({ id, tenantId, name: `CS${i + 1}` })));
    await tx.insert(roles).values([
      { id: exportRole, tenantId, name: 'Xuat' },
      { id: light, tenantId, name: 'Nhe' },
      { id: invalidRole, tenantId, name: 'Loi' },
      { id: mixedRole, tenantId, name: 'Hon hop' },
    ]);
    // Invalid stored grant (audit.view is not grantable at branch); the mixed role adds a real
    // grant the branch manager lacks.
    await tx.insert(rolePermissions).values([
      { tenantId, roleId: invalidRole, permissionKey: 'audit.view', scope: 'branch' },
      { tenantId, roleId: mixedRole, permissionKey: 'audit.view', scope: 'branch' },
      { tenantId, roleId: mixedRole, permissionKey: 'customer.export', scope: 'branch' },
    ]);
    await tx
      .insert(rolePermissions)
      .values({ tenantId, roleId: light, permissionKey: 'chat.view', scope: 'assigned' });
    await tx
      .insert(rolePermissions)
      .values({ tenantId, roleId: exportRole, permissionKey: 'customer.export', scope: 'branch' });
    await tx.insert(users).values(
      Object.entries(ids).map(([k, id]) => ({
        id,
        tenantId,
        fullName: k,
        email: `${k.toLowerCase()}@spa.vn`,
        status: status[k] ?? ('active' as const),
        disabledAt: status[k] === 'disabled' ? new Date() : null,
      })),
    );
    const assign = [
      ['mgr', b1, s.manager],
      ['sale', b1, s.sale],
      ['both', b1, s.sale],
      ['both', b2, s.sale],
      ['peer', b1, s.manager],
      ['owner', null, s.owner],
      ['invOwner', null, s.owner],
      ['disOwner', null, s.owner],
      ['invStrong', b1, exportRole],
      ['disStrong', b1, exportRole],
      ['chain', null, s.sale],
      ['archived', b1, s.sale],
      ['archived', b3, s.sale],
      ['invalidGrant', b1, invalidRole],
      ['disMixed', b1, mixedRole],
    ] as const;
    await tx
      .insert(userBranchRoles)
      .values(
        assign.map(([k, branchId, roleId]) => ({ tenantId, userId: ids[k]!, branchId, roleId })),
      );
    await tx
      .update(branches)
      .set({ status: 'archived', archivedAt: new Date() })
      .where(eq(branches.id, b3));
    return s;
  });
  return { tenantId, b1, b2, b3, ids, sys, exportRole, light, invalidRole, mixedRole };
}

const run = (
  tenantId: string,
  actorId: string,
  target: string | undefined,
  proposed: Assignment[],
  apply = false,
) =>
  withTenant(tenantId, async (tx) => {
    const actor = (await loadEffectivePermissions(tx, actorId))!.effective;
    const change = await authorizeAssignments(tx, actor, target, proposed);
    if (apply) await applyAssignmentDiff(tx, tenantId, target!, change.diff, actorId);
    return change;
  });
const code = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { getStatus?: () => number; code?: string }) => `${e.getStatus?.()} ${e.code}`,
  );
const stored = (tenantId: string, userId: string) =>
  withTenant(tenantId, async (tx) => {
    const rows = await tx.select().from(userBranchRoles).where(eq(userBranchRoles.userId, userId));
    return rows.map((r) => `${r.branchId ?? '*'}:${r.roleId}`).sort();
  });

describe('authorizeAssignments', () => {
  it('case 1: in scope and not stronger succeeds, and the diff separates add/remove/keep', async () => {
    const f = await fixture();
    const { diff } = await run(f.tenantId, f.ids.mgr!, f.ids.sale!, [
      { branchId: f.b1, roleId: f.light },
    ]);
    expect(diff.add).toEqual([{ branchId: f.b1, roleId: f.light }]);
    expect(diff.remove.map((a) => a.roleId)).toEqual([f.sys.sale]);
    const same = await run(f.tenantId, f.ids.mgr!, f.ids.sale!, [
      { branchId: f.b1, roleId: f.sys.sale },
    ]);
    expect([same.diff.add.length, same.diff.remove.length, same.diff.keep.length]).toEqual([
      0, 0, 1,
    ]);
  });

  it('case 2: no user.manage is 403 PERMISSION_DENIED', async () => {
    const f = await fixture();
    await expect(code(run(f.tenantId, f.ids.sale!, f.ids.both!, []))).resolves.toBe(
      '403 PERMISSION_DENIED',
    );
  });

  it('case 3: outside the scope is 404, before any authority check', async () => {
    const f = await fixture();
    // Proposed location outside scope AND an escalating role: scope wins.
    await expect(
      code(run(f.tenantId, f.ids.mgr!, f.ids.sale!, [{ branchId: f.b2, roleId: f.sys.owner }])),
    ).resolves.toBe('404 NOT_FOUND');
    await expect(
      code(run(f.tenantId, f.ids.mgr!, f.ids.sale!, [{ branchId: null, roleId: f.sys.sale }])),
    ).resolves.toBe('404 NOT_FOUND');
    await expect(
      code(run(f.tenantId, f.ids.mgr!, f.ids.sale!, [{ branchId: f.b3, roleId: f.sys.sale }])),
    ).resolves.toBe('404 NOT_FOUND');
    // Target with nothing in the writable scope (chain-wide only, archived-only side, other branch).
    await expect(code(run(f.tenantId, f.ids.mgr!, f.ids.chain!, []))).resolves.toBe(
      '404 NOT_FOUND',
    );
    await expect(code(run(f.tenantId, f.ids.mgr!, f.ids.none!, []))).resolves.toBe('404 NOT_FOUND');
  });

  it('case 4: another tenant is invisible: user, role and branch are 404', async () => {
    const f = await fixture();
    const g = await fixture();
    await expect(code(run(f.tenantId, f.ids.owner!, g.ids.sale!, []))).resolves.toBe(
      '404 NOT_FOUND',
    );
    await expect(
      code(run(f.tenantId, f.ids.owner!, f.ids.sale!, [{ branchId: f.b1, roleId: g.sys.sale }])),
    ).resolves.toBe('404 NOT_FOUND');
    await expect(
      code(run(f.tenantId, f.ids.owner!, f.ids.sale!, [{ branchId: g.b1, roleId: f.sys.sale }])),
    ).resolves.toBe('404 NOT_FOUND');
  });

  it('refuses escalation: a stronger role, a role with a grant the actor lacks, the owner role', async () => {
    const f = await fixture();
    const asMgr = (roleId: string, branchId: string | null = f.b1) =>
      code(run(f.tenantId, f.ids.mgr!, f.ids.sale!, [{ branchId, roleId }]));
    await expect(asMgr(f.exportRole)).resolves.toBe('403 ROLE_ESCALATION');
    await expect(asMgr(f.sys.owner)).resolves.toBe('403 ROLE_ESCALATION');
    // The owner role anywhere but chain-wide is invalid for an owner actor.
    await expect(
      code(run(f.tenantId, f.ids.owner!, f.ids.sale!, [{ branchId: f.b1, roleId: f.sys.owner }])),
    ).resolves.toBe('400 OWNER_ROLE_CHAIN_WIDE_ONLY');
    await expect(
      code(
        run(f.tenantId, f.ids.owner!, f.ids.sale!, [
          { branchId: f.b1, roleId: f.sys.sale },
          { branchId: null, roleId: f.sys.owner },
        ]),
      ),
    ).resolves.toBe(200);
  });

  it('refuses removing or demoting a stronger or owner target', async () => {
    const f = await fixture();
    const asMgr = (target: string, proposed: Assignment[]) =>
      code(run(f.tenantId, f.ids.mgr!, target, proposed));
    // Owner target: not visible to a branch manager at all (chain-wide only).
    await expect(asMgr(f.ids.owner!, [])).resolves.toBe('404 NOT_FOUND');
    // Hidden owner status: an owner also assigned at b1 is visible but protected.
    await withTenant(f.tenantId, (tx) =>
      tx
        .insert(userBranchRoles)
        .values({ tenantId: f.tenantId, userId: f.ids.owner!, branchId: f.b1, roleId: f.sys.sale }),
    );
    await expect(asMgr(f.ids.owner!, [])).resolves.toBe('403 ROLE_ESCALATION');
    await expect(asMgr(f.ids.owner!, [{ branchId: f.b1, roleId: f.light }])).resolves.toBe(
      '403 ROLE_ESCALATION',
    );
    // A peer with a role the actor could not grant (custom export at b1 on a user).
    await expect(asMgr(f.ids.invStrong!, [])).resolves.toBe('403 ROLE_ESCALATION');
    await expect(asMgr(f.ids.invStrong!, [{ branchId: f.b1, roleId: f.sys.sale }])).resolves.toBe(
      '403 ROLE_ESCALATION',
    );
    // An owner actor may.
    await expect(code(run(f.tenantId, f.ids.owner!, f.ids.invStrong!, []))).resolves.toBe(200);
  });

  it('evaluates invited and disabled targets as if active', async () => {
    const f = await fixture();
    for (const k of ['invStrong', 'disStrong']) {
      await expect(code(run(f.tenantId, f.ids.mgr!, f.ids[k]!, []))).resolves.toBe(
        '403 ROLE_ESCALATION',
      );
    }
    // Owner status of an invited/disabled owner (given a visible branch assignment) still counts.
    for (const k of ['invOwner', 'disOwner']) {
      await withTenant(f.tenantId, (tx) =>
        tx
          .insert(userBranchRoles)
          .values({ tenantId: f.tenantId, userId: f.ids[k]!, branchId: f.b1, roleId: f.sys.sale }),
      );
      await expect(code(run(f.tenantId, f.ids.mgr!, f.ids[k]!, []))).resolves.toBe(
        '403 ROLE_ESCALATION',
      );
      await expect(
        code(run(f.tenantId, f.ids.mgr!, f.ids[k]!, [{ branchId: f.b1, roleId: f.light }])),
      ).resolves.toBe('403 ROLE_ESCALATION');
    }
  });

  it('removing a role with an invalid stored grant is not an escalation', async () => {
    const f = await fixture();
    // Authorized actor removes it; the aggregate (its resolved authority is empty) lets a manager.
    await run(f.tenantId, f.ids.mgr!, f.ids.invalidGrant!, [], true);
    expect(await stored(f.tenantId, f.ids.invalidGrant!)).toEqual([]);
    // A weaker actor (no user.manage here) is still refused; an out-of-scope one gets 404.
    const g = await fixture();
    await expect(code(run(g.tenantId, g.ids.sale!, g.ids.invalidGrant!, []))).resolves.toBe(
      '403 PERMISSION_DENIED',
    );
    // Invalid grant plus a real one the actor lacks: the aggregate refuses, even as disabled.
    await expect(code(run(g.tenantId, g.ids.mgr!, g.ids.disMixed!, []))).resolves.toBe(
      '403 ROLE_ESCALATION',
    );
    await expect(code(run(g.tenantId, g.ids.owner!, g.ids.disMixed!, []))).resolves.toBe(200);
  });

  it('scoped replacement keeps every assignment outside the writable scope', async () => {
    const f = await fixture();
    // `both` has sale at b1 (writable) and b2 (not): replace b1 with technician, submit nothing for b2.
    await run(f.tenantId, f.ids.mgr!, f.ids.both!, [{ branchId: f.b1, roleId: f.light }], true);
    expect(await stored(f.tenantId, f.ids.both!)).toEqual(
      [`${f.b1}:${f.light}`, `${f.b2}:${f.sys.sale}`].sort(),
    );
    // Empty replacement clears only the writable set.
    await run(f.tenantId, f.ids.mgr!, f.ids.both!, [], true);
    expect(await stored(f.tenantId, f.ids.both!)).toEqual([`${f.b2}:${f.sys.sale}`]);
    // Archived-branch and other-branch assignments of `archived` stay (only b1 is writable).
    await run(f.tenantId, f.ids.mgr!, f.ids.archived!, [], true);
    expect(await stored(f.tenantId, f.ids.archived!)).toEqual([`${f.b3}:${f.sys.sale}`]);
    // An `all` actor replaces everything, chain-wide included.
    await run(
      f.tenantId,
      f.ids.owner!,
      f.ids.chain!,
      [{ branchId: f.b2, roleId: f.sys.sale }],
      true,
    );
    expect(await stored(f.tenantId, f.ids.chain!)).toEqual([`${f.b2}:${f.sys.sale}`]);
    // ... but never an archived-branch assignment, even for `all`.
    const applied = await run(f.tenantId, f.ids.owner!, f.ids.archived!, [], true);
    expect(await stored(f.tenantId, f.ids.archived!)).toEqual([`${f.b3}:${f.sys.sale}`]);
    expect(applied.diff.remove).toEqual([]);
  });

  it('creation: no target, adds only, same escalation rules, duplicate locations refused', async () => {
    const f = await fixture();
    const created = await run(f.tenantId, f.ids.mgr!, undefined, [
      { branchId: f.b1, roleId: f.sys.sale },
    ]);
    expect(created.target).toBeUndefined();
    expect(created.diff.add).toHaveLength(1);
    await expect(
      code(run(f.tenantId, f.ids.mgr!, undefined, [{ branchId: f.b1, roleId: f.exportRole }])),
    ).resolves.toBe('403 ROLE_ESCALATION');
    await expect(
      code(
        run(f.tenantId, f.ids.mgr!, undefined, [
          { branchId: f.b1, roleId: f.sys.sale },
          { branchId: f.b1, roleId: f.light },
        ]),
      ),
    ).resolves.toBe('400 INVALID_ASSIGNMENTS');
    await expect(
      code(run(f.tenantId, f.ids.mgr!, undefined, [{ branchId: f.b2, roleId: f.sys.sale }])),
    ).resolves.toBe('404 NOT_FOUND');
  });
});
