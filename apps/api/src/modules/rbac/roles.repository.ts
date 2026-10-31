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
import { asc, eq, gt, sql } from 'drizzle-orm';
import { rolePermissions, roles } from '../../db/schema/index.js';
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

/** The role name unique index (case-insensitive per tenant): the one 409 ROLE_NAME_TAKEN source. */
const NAME_INDEX = 'roles_tenant_id_name_key';

/** True when `error` (or its driver cause) is the unique violation of the role name index. */
export function isRoleNameTaken(error: unknown): boolean {
  const e = error as { code?: string; constraint?: string; cause?: unknown } | null | undefined;
  if (e === undefined || e === null) return false;
  if (e.code === '23505' && e.constraint === NAME_INDEX) return true;
  return e.cause !== undefined && e.cause !== error && isRoleNameTaken(e.cause);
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
