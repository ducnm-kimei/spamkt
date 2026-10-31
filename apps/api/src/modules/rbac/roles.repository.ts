// Role definition reads (S1-14b; US-TEN-15; CLAUDE.md invariants 1 and 2), inside the caller's
// withTenant transaction (RLS). Roles are tenant-wide definitions: no branch scope, and nothing here
// touches user_branch_roles, so assignees and member counts can never leak through these reads.
// Detail reads the role row and its grants in ONE statement, so version and grants agree.
import type { Role, RoleListQuery, RoleListResponse, RoleSummary } from '@spamkt/shared';
import { asc, eq, gt, sql } from 'drizzle-orm';
import { roles } from '../../db/schema/index.js';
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

const GRANTS = sql<Role['grants']>`(
  SELECT coalesce(json_agg(json_build_object('permission', rp.permission_key, 'scope', rp.scope)
    ORDER BY rp.permission_key), '[]'::json)
  FROM role_permissions rp
  WHERE rp.tenant_id = ${roles.tenantId} AND rp.role_id = ${roles.id})`;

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
    .select({ ...SUMMARY, grants: GRANTS })
    .from(roles)
    .where(eq(roles.id, id))
    .limit(1);
  return row === undefined ? undefined : { ...summaryOf(row), grants: row.grants };
}
