// Role-change authorization over every holder (S1-14c) against the real schema as spa_app under RLS.
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { loadEffectivePermissions } from '../../src/modules/rbac/permissions.repository.js';
import { authorizeRoleChange } from '../../src/modules/rbac/role-access.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

type Grants = { permission: string; scope: string }[];
const view = (scope: string): Grants => [{ permission: 'chat.view', scope }];

async function fixture() {
  const tenantId = await createTestTenant('Spa role access');
  const [b1, b2, b3] = [uuidv7(), uuidv7(), uuidv7()].sort() as [string, string, string];
  const names = [
    'owner',
    'mgr',
    'mgr12',
    'sale',
    'u1',
    'u2',
    'u3',
    'u4',
    'u5',
    'invited',
    'disabled',
    'u6',
    'u7',
  ];
  const ids = Object.fromEntries(names.map((k) => [k, uuidv7()])) as Record<string, string>;
  const r = Object.fromEntries(
    [
      'plain',
      'other',
      'strong',
      'hidden',
      'chain',
      'archived',
      'inactive',
      'unused',
      'legacy',
      'legacy2',
    ].map((k) => [k, uuidv7()]),
  ) as Record<string, string>;
  const exportRole = uuidv7();
  const sys = await withTenant(tenantId, async (tx) => {
    const s = await seedSystemRoles(tx, tenantId);
    await tx
      .insert(branches)
      .values([b1, b2, b3].map((id, i) => ({ id, tenantId, name: `CS${i + 1}` })));
    await tx.insert(roles).values(
      [...Object.entries(r), ['export', exportRole]].map(([k, id]) => ({
        id: id!,
        tenantId,
        name: `Role ${k}`,
      })),
    );
    await tx.insert(rolePermissions).values([
      ...['legacy', 'legacy2'].map((k) => ({
        tenantId,
        roleId: r[k]!,
        permissionKey: 'audit.view',
        scope: 'branch' as const, // stored invalid grant (dropped by the resolver)
      })),
      ...Object.values(r).map((roleId) => ({
        tenantId,
        roleId,
        permissionKey: 'chat.view',
        scope: 'assigned' as const,
      })),
      { tenantId, roleId: exportRole, permissionKey: 'customer.export', scope: 'branch' as const },
    ]);
    await tx.insert(users).values(
      names.map((k) => ({
        id: ids[k]!,
        tenantId,
        fullName: k,
        email: `${k}@spa.vn`,
        status:
          k === 'invited'
            ? ('invited' as const)
            : k === 'disabled'
              ? ('disabled' as const)
              : ('active' as const),
        disabledAt: k === 'disabled' ? new Date() : null,
      })),
    );
    const assign: [string, string | null, string][] = [
      ['owner', null, s.owner],
      ['mgr', b1, s.manager],
      ['sale', b1, s.sale],
      ['u1', b1, r.plain!],
      ['u2', b2, r.other!],
      ['u3', b1, r.strong!],
      ['u3', b2, exportRole], // stronger than any manager (customer.export)
      ['mgr12', b1, s.manager],
      ['mgr12', b2, s.manager],
      ['u4', b1, r.hidden!],
      ['u5', b2, r.hidden!],
      ['u4', null, r.chain!],
      ['u5', b3, r.archived!],
      ['invited', b1, r.inactive!],
      ['disabled', b1, r.inactive!],
      ['u7', b2, r.legacy!],
      ['u6', b1, r.legacy2!],
      ['u6', b2, exportRole], // stronger than a manager
    ];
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
  return { tenantId, ids, r, sys, b1, b2, b3 };
}

const run = (tenantId: string, actorId: string, roleId: string, next: Grants) =>
  withTenant(tenantId, async (tx) => {
    const actor = (await loadEffectivePermissions(tx, actorId))!.effective;
    return authorizeRoleChange(tx, actorId, actor, roleId, next as never);
  });
const code = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { getStatus?: () => number; code?: string }) => `${e.getStatus?.()} ${e.code}`,
  );

describe('authorizeRoleChange', () => {
  it('case 1: allowed for a covered, not stronger holder; returns the holders', async () => {
    const f = await fixture();
    const res = await run(f.tenantId, f.ids.mgr!, f.r.plain!, view('branch'));
    expect(res.affectedUserIds).toEqual([f.ids.u1]);
  });

  it('case 2: without role.manage is 403 PERMISSION_DENIED', async () => {
    const f = await fixture();
    await expect(code(run(f.tenantId, f.ids.sale!, f.r.plain!, view('branch')))).resolves.toBe(
      '403 PERMISSION_DENIED',
    );
  });

  it('case 3: a holder outside the scope is 404, before any authority verdict', async () => {
    const f = await fixture();
    const escalating = [...view('branch'), { permission: 'customer.export', scope: 'all' }];
    await expect(code(run(f.tenantId, f.ids.mgr!, f.r.other!, escalating))).resolves.toBe(
      '404 NOT_FOUND',
    );
    // u3 is stronger (403) but u2-style hidden holder elsewhere wins: scope first.
    await expect(code(run(f.tenantId, f.ids.mgr!, f.r.hidden!, view('assigned')))).resolves.toBe(
      '404 NOT_FOUND',
    );
  });

  it('case 4: authority: adding a grant the actor lacks, or editing a stronger holder, is 403', async () => {
    const f = await fixture();
    const add = [...view('assigned'), { permission: 'customer.export', scope: 'branch' }];
    await expect(code(run(f.tenantId, f.ids.mgr!, f.r.plain!, add))).resolves.toBe(
      '403 ROLE_ESCALATION',
    );
    // Removing a grant from a role held by a stronger user (holds customer.export elsewhere).
    await expect(code(run(f.tenantId, f.ids.mgr12!, f.r.strong!, []))).resolves.toBe(
      '403 ROLE_ESCALATION',
    );
    await expect(code(run(f.tenantId, f.ids.owner!, f.r.strong!, []))).resolves.toBe(200);
  });

  it('hidden, chain-wide, archived, invited and disabled holders are all covered', async () => {
    const f = await fixture();
    const all = await run(f.tenantId, f.ids.owner!, f.r.hidden!, view('branch'));
    expect(all.affectedUserIds.toSorted()).toEqual([f.ids.u4, f.ids.u5].sort());
    for (const role of [f.r.chain!, f.r.archived!]) {
      await expect(code(run(f.tenantId, f.ids.mgr!, role, view('assigned')))).resolves.toBe(
        '404 NOT_FOUND',
      );
      await expect(code(run(f.tenantId, f.ids.owner!, role, view('assigned')))).resolves.toBe(200);
    }
    const inactive = await run(f.tenantId, f.ids.mgr!, f.r.inactive!, view('branch'));
    expect(inactive.affectedUserIds.toSorted()).toEqual([f.ids.invited, f.ids.disabled].sort());
  });

  it('a disabled or invited holder stronger than the actor, at a covered branch, is 403 (as if active)', async () => {
    for (const k of ['disabled', 'invited'] as const) {
      const f = await fixture();
      await withTenant(f.tenantId, async (tx) => {
        const [x] = await tx.select().from(roles).where(eq(roles.name, 'Role export'));
        await tx.insert(userBranchRoles).values({
          tenantId: f.tenantId,
          userId: f.ids[k]!,
          branchId: f.b2,
          roleId: x!.id,
        });
      });
      // mgr12 covers b1 and b2, so scope passes; the holder holds customer.export, mgr12 does not.
      await expect(
        code(run(f.tenantId, f.ids.mgr12!, f.r.inactive!, view('branch'))),
      ).resolves.toBe('403 ROLE_ESCALATION');
      await expect(
        code(run(f.tenantId, f.ids.owner!, f.r.inactive!, view('branch'))),
      ).resolves.toBe(200);
    }
  });

  it('a stored invalid grant never blocks a repair by an authorized actor', async () => {
    const f = await fixture();
    await expect(code(run(f.tenantId, f.ids.mgr12!, f.r.legacy!, view('branch')))).resolves.toBe(
      200,
    );
    await expect(code(run(f.tenantId, f.ids.mgr12!, f.r.legacy!, []))).resolves.toBe(200);
    // A weaker actor still cannot: u6 holds customer.export elsewhere.
    await expect(code(run(f.tenantId, f.ids.mgr12!, f.r.legacy2!, view('branch')))).resolves.toBe(
      '403 ROLE_ESCALATION',
    );
  });

  it('an invalid or owner-only NEW payload is 422 with or without holders', async () => {
    const f = await fixture();
    const bad: Grants[] = [
      [{ permission: 'channel.connect', scope: 'all' }],
      [{ permission: 'nope.nope', scope: 'all' }],
    ];
    for (const next of bad) {
      for (const role of [f.r.strong!, f.r.unused!, f.r.other!]) {
        await expect(code(run(f.tenantId, f.ids.mgr12!, role, next))).resolves.toBe(
          '422 INVALID_GRANT',
        );
      }
    }
  });

  it('owner and system roles are refused, even for the owner', async () => {
    const f = await fixture();
    for (const id of [f.sys.owner, f.sys.sale, f.sys.manager]) {
      await expect(code(run(f.tenantId, f.ids.owner!, id, view('all')))).resolves.toBe(
        '403 SYSTEM_ROLE_IMMUTABLE',
      );
    }
  });

  it('an unused role needs role.manage and grantable grants only', async () => {
    const f = await fixture();
    expect(
      (await run(f.tenantId, f.ids.mgr!, f.r.unused!, view('branch'))).affectedUserIds,
    ).toEqual([]);
    await expect(
      code(
        run(f.tenantId, f.ids.mgr!, f.r.unused!, [{ permission: 'customer.export', scope: 'all' }]),
      ),
    ).resolves.toBe('403 ROLE_ESCALATION');
    await expect(
      code(
        run(f.tenantId, f.ids.owner!, f.r.unused!, [
          { permission: 'channel.connect', scope: 'all' },
        ]),
      ),
    ).resolves.toBe('422 INVALID_GRANT');
  });

  it('another tenant (or missing) role is 404', async () => {
    const f = await fixture();
    const g = await fixture();
    await expect(code(run(f.tenantId, f.ids.owner!, g.r.unused!, view('all')))).resolves.toBe(
      '404 NOT_FOUND',
    );
    await expect(code(run(f.tenantId, f.ids.owner!, uuidv7(), view('all')))).resolves.toBe(
      '404 NOT_FOUND',
    );
    await expect(code(run(f.tenantId, f.ids.owner!, 'not-a-uuid', view('all')))).resolves.toBe(
      '404 NOT_FOUND',
    );
  });
});
