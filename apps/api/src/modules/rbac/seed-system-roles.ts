// System roles of a tenant (S1-05e; docs/plan/permissions.md §2, erd.md §4; CLAUDE.md invariants
// 1-3). seedSystemRoles(tx, tenantId) runs INSIDE the caller's withTenant transaction (spa_app,
// RLS on): it never opens a connection, a transaction or a savepoint, so the roles and grants
// commit or roll back with the caller's other work (the dev seed's branches and keys).
//
// Insert-and-verify, never update: the five system roles and their grants are copied verbatim from
// SYSTEM_ROLE_TEMPLATES (@spamkt/shared) the first time; later calls only check that the stored
// grants still equal the templates and return the existing ids. Owner grants are permanent and can
// only be inserted by the transaction that inserted the owner role (migration 0015, xmin check), so
// the owner role and its grants are written here at the top level of the caller's transaction (no
// savepoint), and a rerun never tries to add an owner grant. A tenant with drifted, partial or
// renamed-key system roles fails with a stable code and is left unchanged (no repair here).
// Same-tenant calls are serialized on the tenants row (FOR NO KEY UPDATE), so concurrent first runs
// cannot both insert: the second waits, then verifies.
//
// TODO(S1-16, #197): provision_tenant (SQL, SECURITY DEFINER) must take its grants from these same
// templates (generated, or checked by a test against SYSTEM_ROLE_TEMPLATES), never a hand copy.
import { SYSTEM_ROLE_KEYS, SYSTEM_ROLE_TEMPLATES, type SystemRoleKey } from '@spamkt/shared';
import { eq, isNotNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { rolePermissions, roles, tenants } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';

const SEED_ROLES_ERRORS = {
  SYSTEM_ROLES_TENANT_MISSING: 'the tenant row is not visible in this transaction',
  SYSTEM_ROLES_DRIFT: 'the stored system roles differ from the templates; left unchanged',
} as const;

/** Stable code, fixed message: no tenant id, role name or permission in it. */
export class SeedSystemRolesError extends Error {
  override readonly name = 'SeedSystemRolesError';
  constructor(readonly code: keyof typeof SEED_ROLES_ERRORS) {
    super(SEED_ROLES_ERRORS[code]);
  }
}

export type SystemRoleIds = Readonly<Record<SystemRoleKey, string>>;

/** `key=scope` lines of a template or of stored grants, sorted, for an exact comparison. */
const grantLines = (grants: Iterable<readonly [string, string]>) =>
  [...grants].map(([key, scope]) => `${key}=${scope}`).sort();

/**
 * Ensures tenant `tenantId` has exactly the five system roles of SYSTEM_ROLE_TEMPLATES, inside the
 * caller's transaction `tx` (which must be withTenant(tenantId)). Returns their ids by system key.
 * Throws SeedSystemRolesError: SYSTEM_ROLES_TENANT_MISSING when the tenant row is not visible,
 * SYSTEM_ROLES_DRIFT when stored system roles or grants differ from the templates.
 */
export async function seedSystemRoles(tx: Tx, tenantId: string): Promise<SystemRoleIds> {
  const locked = await tx.execute(
    sql`SELECT 1 FROM ${tenants} WHERE ${tenants.id} = ${tenantId} FOR NO KEY UPDATE`,
  );
  if (locked.rows.length === 0) throw new SeedSystemRolesError('SYSTEM_ROLES_TENANT_MISSING');

  const existing = await tx
    .select({ id: roles.id, systemKey: roles.systemKey })
    .from(roles)
    .where(isNotNull(roles.systemKey));
  if (existing.length === 0) return insertAll(tx, tenantId);

  const ids = Object.fromEntries(existing.map((r) => [r.systemKey!, r.id]));
  if (existing.length !== SYSTEM_ROLE_KEYS.length || SYSTEM_ROLE_KEYS.some((k) => !ids[k])) {
    throw new SeedSystemRolesError('SYSTEM_ROLES_DRIFT');
  }
  const stored = await tx
    .select({
      roleId: rolePermissions.roleId,
      key: rolePermissions.permissionKey,
      scope: rolePermissions.scope,
    })
    .from(rolePermissions)
    .innerJoin(roles, eq(roles.id, rolePermissions.roleId))
    .where(isNotNull(roles.systemKey));
  for (const key of SYSTEM_ROLE_KEYS) {
    const actual = grantLines(
      stored.filter((g) => g.roleId === ids[key]).map((g) => [g.key, g.scope]),
    );
    const expected = grantLines(Object.entries(SYSTEM_ROLE_TEMPLATES[key].grants));
    if (actual.join('\n') !== expected.join('\n')) {
      throw new SeedSystemRolesError('SYSTEM_ROLES_DRIFT');
    }
  }
  return ids as SystemRoleIds;
}

/** First run: every role in one statement, then every grant in one statement (owner included). */
async function insertAll(tx: Tx, tenantId: string): Promise<SystemRoleIds> {
  const ids = Object.fromEntries(SYSTEM_ROLE_KEYS.map((k) => [k, uuidv7()])) as Record<
    SystemRoleKey,
    string
  >;
  await tx.insert(roles).values(
    SYSTEM_ROLE_KEYS.map((key) => ({
      id: ids[key],
      tenantId,
      name: SYSTEM_ROLE_TEMPLATES[key].name,
      systemKey: key,
      isSystem: true,
    })),
  );
  await tx.insert(rolePermissions).values(
    SYSTEM_ROLE_KEYS.flatMap((key) =>
      Object.entries(SYSTEM_ROLE_TEMPLATES[key].grants).map(([permissionKey, scope]) => ({
        tenantId,
        roleId: ids[key],
        permissionKey,
        scope: scope as (typeof rolePermissions.$inferInsert)['scope'],
      })),
    ),
  );
  return ids;
}
