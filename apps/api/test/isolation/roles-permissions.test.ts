// roles and role_permissions as the runtime roles see them (S1-05b, migration 0015; CLAUDE.md
// invariants 1-3). Tenant-isolated under FORCE RLS: tenant A never reads, changes or deletes tenant
// B's roles or grants, and cannot write rows for B. spa_app creates, deletes, renames roles and
// changes grant scopes only; the owner triggers hold for it too (owner role and its grants
// immutable, channel.connect and customer.portal_code_view system-only: owner and manager). spa_platform has no privilege on either table. Owner-side
// catalog, constraint and trigger matrix: test/db/roles-permissions.test.sql.
import { PERMISSION_CATALOGUE, PERMISSION_SCOPES } from '@spamkt/shared';
import { asc, eq, sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  SYSTEM_ONLY_PERMISSIONS,
  OWNER_ROLE_KEY,
  ROLE_PERMISSION_SCOPES,
  rolePermissions,
  roles,
} from '../../src/db/schema/index.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { errorSqlState, failureOf, onFreshConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const DENIED = '42501';

/** A tenant with an owner role (chat.view, channel.connect) and a custom role (chat.view). */
async function tenantWithRoles(name = 'Spa roles') {
  const tenantId = await createTestTenant(name);
  const [ownerId, customId] = [uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.insert(roles).values([
      { id: ownerId, tenantId, name: 'Chủ sở hữu', systemKey: OWNER_ROLE_KEY, isSystem: true },
      { id: customId, tenantId, name: 'Lễ tân' },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId, roleId: ownerId, permissionKey: 'chat.view', scope: 'all' },
      { tenantId, roleId: ownerId, permissionKey: SYSTEM_ONLY_PERMISSIONS[0], scope: 'all' },
      { tenantId, roleId: customId, permissionKey: 'chat.view', scope: 'assigned' },
    ]);
  });
  return { tenantId, ownerId, customId };
}
/** What tenant `id` sees through spa_app: its roles and grants. */
const snapshot = (id: string) =>
  withTenant(id, async (tx) => ({
    roles: await tx.select().from(roles).orderBy(asc(roles.id)),
    grants: await tx
      .select()
      .from(rolePermissions)
      .orderBy(asc(rolePermissions.roleId), asc(rolePermissions.permissionKey)),
  }));
const asApp = (id: string, statement: SQL) => withTenant(id, (tx) => tx.execute(statement));

afterAll(async () => {
  await closeDatabase();
});

describe('schema constants match @spamkt/shared', () => {
  it('scopes come from the catalogue', () => {
    expect(ROLE_PERMISSION_SCOPES).toEqual(PERMISSION_SCOPES);
  });

  it("the catalogue's system-only set is exactly the key the protect_owner trigger protects (0015, 0093)", async () => {
    const systemOnly = Object.entries(PERMISSION_CATALOGUE)
      .filter(([, definition]) => definition.systemOnly)
      .map(([key]) => key);
    expect(systemOnly).toEqual([...SYSTEM_ONLY_PERMISSIONS]);
    // Every permission key the trigger names (quoted dotted literals in its body).
    const [fn] = await onFreshConnection((q) =>
      q(
        `SELECT prosrc FROM pg_proc WHERE oid = 'public.role_permissions_protect_owner()'::regprocedure`,
      ),
    );
    const named = [...String(fn!.prosrc).matchAll(/'([a-z_]+(?:\.[a-z_]+)+)'/g)].map((m) => m[1]);
    expect([...new Set(named)]).toEqual(systemOnly);
  });
});

describe('roles / role_permissions: tenant isolation', () => {
  it("A sees only its own rows; updates and deletes aimed at B's rows reach nothing", async () => {
    const [a, b] = [await tenantWithRoles('Spa A'), await tenantWithRoles('Spa B')];
    const beforeB = await snapshot(b.tenantId);
    const seen = await snapshot(a.tenantId);
    expect(seen.roles.map((r) => r.id).sort()).toEqual([a.ownerId, a.customId].sort());
    expect(seen.grants.every((g) => g.tenantId === a.tenantId)).toBe(true);
    for (const statement of [
      sql`UPDATE roles SET name = 'X' WHERE id = ${b.customId}`,
      sql`UPDATE role_permissions SET scope = 'all' WHERE role_id = ${b.customId}`,
      sql`DELETE FROM role_permissions WHERE role_id = ${b.customId}`,
      sql`DELETE FROM roles WHERE id = ${b.customId}`,
    ]) {
      expect((await asApp(a.tenantId, statement)).rowCount).toBe(0);
    }
    expect(await snapshot(b.tenantId)).toEqual(beforeB);
  });

  it('A cannot create roles or grants for B (WITH CHECK 42501; composite FK 23503)', async () => {
    const [a, b] = [await tenantWithRoles('Spa A'), await tenantWithRoles('Spa B')];
    const beforeB = await snapshot(b.tenantId);
    const role = withTenant(a.tenantId, (tx) =>
      tx.insert(roles).values({ tenantId: b.tenantId, name: 'Lạ' }),
    );
    expect(await sqlState(role)).toBe(DENIED);
    const grant = withTenant(a.tenantId, (tx) =>
      tx.insert(rolePermissions).values({
        tenantId: b.tenantId,
        roleId: b.customId,
        permissionKey: 'chat.send',
        scope: 'all',
      }),
    );
    expect(await sqlState(grant)).toBe(DENIED);
    // No roles row has (tenant_id = A, id = B's role): the composite key refuses it.
    const crossed = withTenant(a.tenantId, (tx) =>
      tx.insert(rolePermissions).values({
        tenantId: a.tenantId,
        roleId: b.customId,
        permissionKey: 'chat.send',
        scope: 'all',
      }),
    );
    expect(await sqlState(crossed)).toBe('23503');
    expect(await snapshot(b.tenantId)).toEqual(beforeB);
  });

  it('the same names and system keys are valid in two tenants', async () => {
    const [a, b] = [await tenantWithRoles('Spa A'), await tenantWithRoles('Spa B')];
    const names = async (id: string) =>
      (await snapshot(id)).roles.map((r) => `${r.name}|${r.systemKey ?? ''}`).sort();
    expect(await names(a.tenantId)).toEqual(await names(b.tenantId));
  });

  it.each(['roles', 'role_permissions'])(
    '%s: fails closed on a fresh connection without app.tenant_id',
    async (table) => {
      await tenantWithRoles();
      const error = await failureOf(() => onFreshConnection((q) => q(`SELECT * FROM ${table}`)));
      expect(errorSqlState(error)).toBe('42704');
    },
  );
});

describe('roles / role_permissions as spa_app', () => {
  it('renames a custom role, bumps its version, changes a grant scope, deletes the role', async () => {
    const a = await tenantWithRoles();
    await withTenant(a.tenantId, async (tx) => {
      await tx
        .update(roles)
        .set({ name: 'Lễ tân chính', version: sql`${roles.version} + 1` })
        .where(eq(roles.id, a.customId));
      await tx
        .update(rolePermissions)
        .set({ scope: 'branch' })
        .where(eq(rolePermissions.roleId, a.customId));
    });
    let seen = await snapshot(a.tenantId);
    expect(seen.roles.find((r) => r.id === a.customId)).toMatchObject({
      name: 'Lễ tân chính',
      version: 2,
    });
    expect(seen.grants.find((g) => g.roleId === a.customId)?.scope).toBe('branch');
    await withTenant(a.tenantId, (tx) => tx.delete(roles).where(eq(roles.id, a.customId)));
    seen = await snapshot(a.tenantId);
    expect(seen.roles.map((r) => r.id)).toEqual([a.ownerId]);
    expect(seen.grants.map((g) => g.roleId)).toEqual([a.ownerId, a.ownerId]);
  });

  it('adds owner grants only in the transaction that created the owner role', async () => {
    // tenantWithRoles seeded the owner role and its two grants in one transaction (accepted).
    const a = await tenantWithRoles();
    const before = await snapshot(a.tenantId);
    for (const permissionKey of ['chat.send', 'shift.register']) {
      const later = withTenant(a.tenantId, (tx) =>
        tx
          .insert(rolePermissions)
          .values({ tenantId: a.tenantId, roleId: a.ownerId, permissionKey, scope: 'all' }),
      );
      expect(await sqlState(later)).toBe(DENIED);
    }
    expect(await snapshot(a.tenantId)).toEqual(before);
  });

  it.each<readonly [string, (a: Ids) => SQL]>([
    [
      'rename the owner role',
      (a: Ids) => sql`UPDATE roles SET name = 'Boss' WHERE id = ${a.ownerId}`,
    ],
    ['delete the owner role', (a: Ids) => sql`DELETE FROM roles WHERE id = ${a.ownerId}`],
    [
      'change an owner grant',
      (a: Ids) => sql`UPDATE role_permissions SET scope = 'branch' WHERE role_id = ${a.ownerId}`,
    ],
    [
      'delete an owner grant',
      (a: Ids) => sql`DELETE FROM role_permissions WHERE role_id = ${a.ownerId}`,
    ],
    ...SYSTEM_ONLY_PERMISSIONS.map(
      (key) =>
        [
          `grant the system-only permission ${key} to a custom role`,
          (a: Ids) => sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
                        VALUES (${a.tenantId}, ${a.customId}, ${key}, 'all')`,
        ] as const,
    ),
    // Column grants: no system key, provenance or key changes at all.
    [
      'promote a custom role (system_key)',
      (a: Ids) =>
        sql`UPDATE roles SET system_key = ${OWNER_ROLE_KEY}, is_system = true WHERE id = ${a.customId}`,
    ],
    [
      'set created_by',
      (a: Ids) => sql`UPDATE roles SET created_by = NULL WHERE id = ${a.customId}`,
    ],
    [
      'set based_on_role_id',
      (a: Ids) => sql`UPDATE roles SET based_on_role_id = NULL WHERE id = ${a.customId}`,
    ],
    [
      'move a grant (role_id)',
      (a: Ids) =>
        sql`UPDATE role_permissions SET role_id = ${a.ownerId} WHERE role_id = ${a.customId}`,
    ],
    [
      'rename a grant (permission_key)',
      (a: Ids) =>
        sql`UPDATE role_permissions SET permission_key = 'chat.send' WHERE role_id = ${a.customId}`,
    ],
    ['TRUNCATE', () => sql`TRUNCATE roles, role_permissions`],
  ])('cannot %s (42501); rows unchanged', async (_what, statement) => {
    const a = await tenantWithRoles();
    const before = await snapshot(a.tenantId);
    expect(await sqlState(asApp(a.tenantId, statement(a)))).toBe(DENIED);
    expect(await snapshot(a.tenantId)).toEqual(before);
  });
});

type Ids = Awaited<ReturnType<typeof tenantWithRoles>>;

describe('roles / role_permissions as spa_platform: no privilege, even inside a tenant', () => {
  it.each([
    sql`SELECT 1 FROM roles`,
    sql`SELECT 1 FROM role_permissions`,
    sql`INSERT INTO roles (id, tenant_id, name)
          VALUES (gen_random_uuid(), current_setting('app.tenant_id')::uuid, 'P')`,
    sql`UPDATE roles SET name = 'P'`,
    sql`UPDATE role_permissions SET scope = 'all'`,
    sql`DELETE FROM roles`,
    sql`DELETE FROM role_permissions`,
  ])('is denied %# (42501)', async (statement) => {
    const a = await tenantWithRoles();
    const before = await snapshot(a.tenantId);
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(statement)))).toBe(
      DENIED,
    );
    expect(await snapshot(a.tenantId)).toEqual(before);
  });
});
