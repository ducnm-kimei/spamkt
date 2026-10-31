// Role definition reads (S1-14b; US-TEN-15; CLAUDE.md invariants 1 and 2), inside the caller's
// withTenant transaction (RLS). Roles are tenant-wide definitions: no branch scope, and nothing here
// touches user_branch_roles, so assignees and member counts can never leak through these reads.
// Decision: any role.manage holder (the catalogue allows it at branch scope, "khong vuot quyen
// minh", permissions.md) reads ALL role definitions of the tenant; this exposes definitions only,
// never who holds them.
// Detail reads the role row and its grants in ONE statement, so version and grants agree.
import {
  auditPermissionGrantSchema,
  type Role,
  type RoleListQuery,
  type RoleListResponse,
  type RoleSummary,
} from '@spamkt/shared';
import { alias } from 'drizzle-orm/pg-core';
import { and, asc, eq, gt, inArray, notInArray, sql } from 'drizzle-orm';
import { ROLE_NAME_INDEX, rolePermissions, roles, userBranchRoles } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';

const SUMMARY = {
  id: roles.id,
  name: roles.name,
  systemKey: roles.systemKey,
  isSystem: roles.isSystem,
  basedOnRoleId: roles.basedOnRoleId,
  version: roles.version,
  createdAt: roles.createdAt,
  updatedAt: roles.updatedAt,
};

type Row = Omit<RoleSummary, 'createdAt' | 'updatedAt'> & { createdAt: Date; updatedAt: Date };
const summaryOf = ({ createdAt, updatedAt, ...rest }: Row): RoleSummary => ({
  ...rest,
  createdAt: createdAt.toISOString(),
  updatedAt: updatedAt.toISOString(),
});

// Explicit aliases: `r` is the outer roles row, `rp` the inner grants, so a column can never bind
// to the wrong table.
const r = alias(roles, 'r');
const GRANTS = sql<unknown[]>`(
  SELECT coalesce(json_agg(json_build_object('permission', rp.permission_key, 'scope', rp.scope)
    ORDER BY rp.permission_key), '[]'::json)
  FROM role_permissions rp
  WHERE rp.tenant_id = ${r.tenantId} AND rp.role_id = ${r.id})`;

// role_permissions.permission_key is free text: a key removed from the catalogue (or a legacy
// scope) is omitted from the response so the role stays openable instead of failing validation.
const knownGrants = (raw: unknown[]): Role['grants'] =>
  raw.flatMap((g) => {
    const parsed = auditPermissionGrantSchema.safeParse(g);
    return parsed.success ? [parsed.data] : [];
  });

/** A page of role definitions by id (stable cursor); RLS limits it to the tenant. */
export async function listRoles(tx: Tx, query: RoleListQuery): Promise<RoleListResponse> {
  const rows = (
    await tx
      .select(SUMMARY)
      .from(roles)
      .where(query.cursor === undefined ? undefined : gt(roles.id, query.cursor))
      .orderBy(asc(roles.id))
      .limit(query.limit + 1)
  ).map(summaryOf);
  const items = rows.slice(0, query.limit);
  return { items, nextCursor: rows.length > query.limit ? items[items.length - 1]!.id : null };
}

/** One role with its grants; undefined when missing or of another tenant (RLS). */
export async function findRole(tx: Tx, id: string): Promise<Role | undefined> {
  const [row] = await tx
    .select({
      id: r.id,
      name: r.name,
      systemKey: r.systemKey,
      isSystem: r.isSystem,
      basedOnRoleId: r.basedOnRoleId,
      version: r.version,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      grants: GRANTS,
    })
    .from(r)
    .where(eq(r.id, id))
    .limit(1);
  return row === undefined ? undefined : { ...summaryOf(row), grants: knownGrants(row.grants) };
}

/** True when `error` (or its driver cause) is the unique violation of the role name index. */
export function isRoleNameTaken(error: unknown): boolean {
  return causeChainHas(error, '23505', ROLE_NAME_INDEX);
}

/** One predicate for "system role" in update and delete: either marker makes the role immutable. */
export const isSystemRole = (r: { systemKey: string | null; isSystem: boolean }): boolean =>
  r.systemKey !== null || r.isSystem;

/** Walks `error` and its driver causes (at most 5 levels, cycle-safe) for a pg code + constraint. */
function causeChainHas(error: unknown, code: string, constraint: string): boolean {
  let e: unknown = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth += 1) {
    const x = e as { code?: string; constraint?: string; cause?: unknown };
    if (x.code === code && x.constraint === constraint) return true;
    e = x.cause;
  }
  return false;
}

/**
 * Inserts a CUSTOM role (is_system false, no system key, version 1 by the column defaults) and its
 * grants in the caller's transaction. The caller authorized `grants`; identity is passed by the
 * server, never by the client.
 */
export async function insertCustomRole(
  tx: Tx,
  row: {
    id: string;
    tenantId: string;
    name: string;
    basedOnRoleId: string | null;
    createdBy: string;
    grants: Role['grants'];
  },
): Promise<void> {
  const { grants, ...role } = row;
  await tx.insert(roles).values(role);
  if (grants.length === 0) return;
  await tx.insert(rolePermissions).values(
    grants.map((g) => ({
      tenantId: row.tenantId,
      roleId: row.id,
      permissionKey: g.permission,
      scope: g.scope,
    })),
  );
}

/**
 * Renames and/or bumps the version of a CUSTOM role, only when `version` is still the one the
 * caller read; false when nothing matched (stale version). The version moves on every real change.
 */
export async function bumpRole(
  tx: Tx,
  id: string,
  version: number,
  name: string | undefined,
): Promise<boolean> {
  const done = await tx
    .update(roles)
    .set({ ...(name === undefined ? {} : { name }), version: version + 1, updatedAt: new Date() })
    .where(and(eq(roles.id, id), eq(roles.version, version), eq(roles.isSystem, false)))
    .returning({ id: roles.id });
  return done.length === 1;
}

/**
 * Replaces the grants of `roleId` with `grants` by DIFF in the caller's transaction: rows not in
 * the new set are deleted (stored keys the catalogue no longer knows included), changed scopes are
 * updated, new keys inserted. Rows that stay are never deleted, so a concurrent reader never sees
 * the role without grants (and the revision lock serializes writers anyway).
 */
export async function replaceGrants(
  tx: Tx,
  tenantId: string,
  roleId: string,
  grants: Role['grants'],
): Promise<void> {
  const keys = grants.map((g) => g.permission);
  await tx
    .delete(rolePermissions)
    .where(
      and(
        eq(rolePermissions.roleId, roleId),
        keys.length === 0 ? undefined : notInArray(rolePermissions.permissionKey, keys),
      ),
    );
  if (keys.length === 0) return;
  const stored = await tx
    .select({ key: rolePermissions.permissionKey, scope: rolePermissions.scope })
    .from(rolePermissions)
    .where(and(eq(rolePermissions.roleId, roleId), inArray(rolePermissions.permissionKey, keys)));
  const have = new Map(stored.map((g) => [g.key, g.scope]));
  for (const g of grants) {
    if (!have.has(g.permission)) {
      await tx.insert(rolePermissions).values({
        tenantId,
        roleId,
        permissionKey: g.permission,
        scope: g.scope,
      });
    } else if (have.get(g.permission) !== g.scope) {
      await tx
        .update(rolePermissions)
        .set({ scope: g.scope, updatedAt: new Date() })
        .where(
          and(eq(rolePermissions.roleId, roleId), eq(rolePermissions.permissionKey, g.permission)),
        );
    }
  }
}

/** True when `error` (or its driver cause) is the FK violation of an assignment of the role. */
export function isRoleInUse(error: unknown): boolean {
  return causeChainHas(error, '23503', 'user_branch_roles_role_fk');
}

/** True when ANY assignment names the role: any status, branch, chain-wide or archived location. */
export async function hasRoleHolder(tx: Tx, roleId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: userBranchRoles.id })
    .from(userBranchRoles)
    .where(eq(userBranchRoles.roleId, roleId))
    .limit(1);
  return row !== undefined;
}

/**
 * Deletes a CUSTOM role. Its grants go by the FK cascade, the clones' based_on_role_id becomes
 * NULL (column-specific SET NULL, tenant_id untouched). False when no custom row matched.
 */
export async function deleteCustomRole(tx: Tx, id: string): Promise<boolean> {
  // Clones about to lose their pointer change (version, updated_at) like any other edit; the
  // SET NULL cascade itself would leave both untouched.
  await tx
    .update(roles)
    .set({ version: sql`${roles.version} + 1`, updatedAt: new Date() })
    .where(and(eq(roles.basedOnRoleId, id), eq(roles.isSystem, false)));
  const done = await tx
    .delete(roles)
    .where(and(eq(roles.id, id), eq(roles.isSystem, false)))
    .returning({ id: roles.id });
  return done.length === 1;
}
