// seedSystemRoles (S1-05e; permissions.md §2, erd.md §4; CLAUDE.md invariants 1-3) against the
// Compose Postgres as spa_app, inside withTenant. Fresh UUID v7 tenants per test (never deleted).
// The expected rows come from SYSTEM_ROLE_TEMPLATES (whose cell-by-cell match with permissions.md §2
// is packages/shared/src/system-role-templates.test.ts); this suite checks that the database holds
// exactly them, that reruns and concurrent runs converge without writes, that drift is refused,
// and that everything lives and dies with the caller's transaction.
import { PERMISSION_CATALOGUE, SYSTEM_ROLE_KEYS, SYSTEM_ROLE_TEMPLATES } from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  OWNER_ROLE_KEY,
  rolePermissions,
  roles,
  SYSTEM_ROLE_KEYS as DB_SYSTEM_ROLE_KEYS,
} from '../../src/db/schema/index.js';
import { SeedSystemRolesError, seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { failureOf, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const seed = (tenantId: string) => withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));

/** Every role and grant row of the tenant, as stored. */
const stored = (tenantId: string) =>
  withTenant(tenantId, async (tx) => ({
    roles: await tx.select().from(roles).orderBy(roles.id),
    grants: await tx
      .select()
      .from(rolePermissions)
      .orderBy(rolePermissions.roleId, rolePermissions.permissionKey),
  }));

/** `systemKey|name|permission=scope` lines expected from the templates. */
const expectedLines = () =>
  SYSTEM_ROLE_KEYS.flatMap((key) =>
    Object.entries(SYSTEM_ROLE_TEMPLATES[key].grants).map(
      ([permission, scope]) => `${key}|${SYSTEM_ROLE_TEMPLATES[key].name}|${permission}=${scope}`,
    ),
  ).sort();

async function storedLines(tenantId: string) {
  const { roles: rs, grants } = await stored(tenantId);
  const byId = new Map(rs.map((r) => [r.id, r]));
  return grants
    .map((g) => {
      const role = byId.get(g.roleId)!;
      return `${role.systemKey}|${role.name}|${g.permissionKey}=${g.scope}`;
    })
    .sort();
}

afterAll(async () => {
  await closeDatabase();
});

describe('seedSystemRoles: first run', () => {
  it('the database system-role keys equal the shared ones', () => {
    expect(DB_SYSTEM_ROLE_KEYS).toEqual(SYSTEM_ROLE_KEYS);
  });

  it('inserts exactly the five templates and their grants; returns their ids', async () => {
    const tenantId = await createTestTenant();
    const ids = await seed(tenantId);
    const { roles: rs } = await stored(tenantId);
    expect(rs).toHaveLength(5);
    expect(Object.keys(ids).sort()).toEqual([...SYSTEM_ROLE_KEYS].sort());
    for (const role of rs) {
      expect(role).toMatchObject({
        tenantId,
        isSystem: true,
        version: 1,
        createdBy: null,
        basedOnRoleId: null,
      });
      expect(ids[role.systemKey!]).toBe(role.id);
    }
    expect(await storedLines(tenantId)).toEqual(expectedLines());
    // Every stored key is a catalogue permission; channel.connect only on owner and manager (0093).
    const { grants } = await stored(tenantId);
    expect(grants.every((g) => g.permissionKey in PERMISSION_CATALOGUE)).toBe(true);
    expect(
      grants
        .filter((g) => g.permissionKey === 'channel.connect')
        .map((g) => g.roleId)
        .sort(),
    ).toEqual([ids.owner, ids.manager].sort());
    // S24-03a1 (0113): customer.portal_code_view at all, on owner and manager only.
    const codeView = grants.filter((g) => g.permissionKey === 'customer.portal_code_view');
    expect(codeView.map((g) => g.roleId).sort()).toEqual([ids.owner, ids.manager].sort());
    expect(codeView.every((g) => g.scope === 'all')).toBe(true);
    // S25-01a (0114): inventory.cost_view only on owner (all) and manager (branch).
    const costView = grants.filter((g) => g.permissionKey === 'inventory.cost_view');
    expect(costView).toHaveLength(2);
    expect(costView.find((g) => g.roleId === ids.owner)?.scope).toBe('all');
    expect(costView.find((g) => g.roleId === ids.manager)?.scope).toBe('branch');
  });

  it('two tenants each get their own five roles, invisible to each other', async () => {
    const [a, b] = [await createTestTenant('Spa A'), await createTestTenant('Spa B')];
    const [idsA, idsB] = [await seed(a), await seed(b)];
    // Disjoint id sets: no role of A is a role of B.
    const shared = Object.values(idsA).filter((id) => Object.values(idsB).includes(id));
    expect(shared).toEqual([]);
    for (const [tenantId, ids] of [
      [a, idsA],
      [b, idsB],
    ] as const) {
      const { roles: rs } = await stored(tenantId);
      expect(rs.map((r) => r.id).sort()).toEqual(Object.values(ids).sort());
      expect(await storedLines(tenantId)).toEqual(expectedLines());
    }
  });

  it('fails with SYSTEM_ROLES_TENANT_MISSING when the tenant row is not visible', async () => {
    const missing = uuidv7();
    const error = await failureOf(() => seed(missing));
    expect(error).toBeInstanceOf(SeedSystemRolesError);
    expect(error).toMatchObject({ code: 'SYSTEM_ROLES_TENANT_MISSING' });
  });

  it('fails with SYSTEM_ROLES_CONTEXT_MISMATCH for another tenant or a non-UUID; nothing written', async () => {
    const [a, b] = [await createTestTenant('Spa A'), await createTestTenant('Spa B')];
    for (const other of [b, 'not-a-uuid']) {
      const error = await failureOf(() => withTenant(a, (tx) => seedSystemRoles(tx, other)));
      expect(error).toMatchObject({ code: 'SYSTEM_ROLES_CONTEXT_MISMATCH' });
    }
    expect(await stored(a)).toEqual({ roles: [], grants: [] });
    expect(await stored(b)).toEqual({ roles: [], grants: [] });
  });

  it('a custom role holding a template name is SYSTEM_ROLES_CONFLICT; nothing inserted', async () => {
    const tenantId = await createTestTenant();
    await withTenant(tenantId, (tx) => tx.insert(roles).values({ tenantId, name: 'QUẢN LÝ' }));
    const before = await stored(tenantId);
    const error = await failureOf(() => seed(tenantId));
    expect(error).toBeInstanceOf(SeedSystemRolesError);
    expect(error).toMatchObject({ code: 'SYSTEM_ROLES_CONFLICT', sqlState: '23505' });
    // Fixed message only: no SQL, parameters, names or driver error.
    expect((error as Error).message).toBe(
      'an existing role conflicts with a system role name; nothing inserted',
    );
    expect((error as Error).cause).toBeUndefined();
    expect(await stored(tenantId)).toEqual(before);
  });
});

describe('seedSystemRoles: reruns', () => {
  it('a second run is a no-op: same ids, rows unchanged (no UPDATE)', async () => {
    const tenantId = await createTestTenant();
    const first = await seed(tenantId);
    const before = await stored(tenantId);
    expect(await seed(tenantId)).toEqual(first);
    expect(await stored(tenantId)).toEqual(before);
  });

  it('concurrent first runs converge on one set of roles', async () => {
    const tenantId = await createTestTenant();
    const results = await Promise.all([1, 2, 3].map(() => seed(tenantId)));
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
    expect((await stored(tenantId)).roles).toHaveLength(5);
    expect(await storedLines(tenantId)).toEqual(expectedLines());
  });

  it.each([
    [
      'a changed scope',
      (ids: Record<string, string>) =>
        sql`UPDATE role_permissions SET scope = 'all' WHERE role_id = ${ids.manager} AND permission_key = 'chat.view'`,
    ],
    [
      'a removed grant',
      (ids: Record<string, string>) =>
        sql`DELETE FROM role_permissions WHERE role_id = ${ids.sale} AND permission_key = 'report.view'`,
    ],
    [
      'an extra grant',
      (ids: Record<string, string>) =>
        sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
              VALUES (current_setting('app.tenant_id')::uuid, ${ids.technician}, 'customer.export', 'own')`,
    ],
    [
      'a missing system role',
      (ids: Record<string, string>) => sql`DELETE FROM roles WHERE id = ${ids.doctor}`,
    ],
    [
      'a renamed system role',
      (ids: Record<string, string>) =>
        sql`UPDATE roles SET name = 'Trưởng ca' WHERE id = ${ids.manager}`,
    ],
  ])('refuses drift (%s) with SYSTEM_ROLES_DRIFT and changes nothing', async (_what, drift) => {
    const tenantId = await createTestTenant();
    const ids = await seed(tenantId);
    await withTenant(tenantId, (tx) => tx.execute(drift(ids)));
    const before = await stored(tenantId);
    expect(await failureOf(() => seed(tenantId))).toMatchObject({ code: 'SYSTEM_ROLES_DRIFT' });
    expect(await stored(tenantId)).toEqual(before);
  });
});

describe("seedSystemRoles: the caller's transaction", () => {
  it('a failure later in the caller transaction rolls the roles back; a rerun seeds them', async () => {
    const tenantId = await createTestTenant();
    const run = withTenant(tenantId, async (tx) => {
      await seedSystemRoles(tx, tenantId);
      throw new Error('injected');
    });
    expect(await failureOf(() => run)).toMatchObject({ message: 'injected' });
    expect(await stored(tenantId)).toEqual({ roles: [], grants: [] });
    await seed(tenantId);
    expect(await storedLines(tenantId)).toEqual(expectedLines());
  });

  it('runs with the caller tenant context and other writes of the same transaction', async () => {
    const tenantId = await createTestTenant();
    const seen = await withTenant(tenantId, async (tx) => {
      const ids = await seedSystemRoles(tx, tenantId);
      const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(roles);
      return { ids, count: row!.n };
    });
    expect(seen.count).toBe(5);
    expect((await stored(tenantId)).roles.map((r) => r.id).sort()).toEqual(
      Object.values(seen.ids).sort(),
    );
  });

  it('owner grants stay immutable afterwards: no new grant, no change, no removal (42501)', async () => {
    const tenantId = await createTestTenant();
    const ids = await seed(tenantId);
    const before = await stored(tenantId);
    const owner = and(
      eq(rolePermissions.roleId, ids[OWNER_ROLE_KEY]),
      eq(rolePermissions.permissionKey, 'chat.view'),
    );
    // Thunks: each attempt starts only when awaited (no unobserved rejection).
    for (const attempt of [
      () =>
        withTenant(tenantId, (tx) =>
          tx
            .insert(rolePermissions)
            .values({ tenantId, roleId: ids.owner, permissionKey: 'shift.register', scope: 'own' }),
        ),
      () =>
        withTenant(tenantId, (tx) =>
          tx.update(rolePermissions).set({ scope: 'branch' }).where(owner),
        ),
      () => withTenant(tenantId, (tx) => tx.delete(rolePermissions).where(owner)),
      () => withTenant(tenantId, (tx) => tx.delete(roles).where(eq(roles.id, ids.owner))),
    ]) {
      expect(await sqlState(attempt())).toBe('42501');
    }
    expect(await stored(tenantId)).toEqual(before);
  });
});
