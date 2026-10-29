// Complete-account authorization (S1-09a; permissions.md §4.2 rule 3, §5, §6; CLAUDE.md invariants
// 2, 3). For an operation on the WHOLE account of another user (session inspection and revocation,
// disable/enable, unlock, password links): the actor's Scope of the managing permission must cover
// EVERY stored assignment of the target, not just one.
//
//   - actor lacks the permission: 403 PERMISSION_DENIED;
//   - target missing, of another tenant (RLS), or not completely covered: 404 NOT_FOUND, the same
//     body, so a partially visible multi-branch target reveals nothing;
//   - covered, but the actor is weaker than the target (canAssign's owner rule over the target's
//     stored owner status, isNotWeakerThan over its permissions): 403 ROLE_ESCALATION.
//
// Coverage per assignment reuses scopePredicate (one rule with every scoped query): branch scope
// covers an assignment at one of its branches, `all` covers everything including chain-wide
// (branch_id NULL) assignments and a target with none; a chain-wide assignment or a target with no
// assignment is NEVER covered by a branch scope. An assignment at an archived branch is covered
// only by `all`: it cannot widen access, but it cannot be ignored either (fail closed). Owner
// status comes from the STORED assignments (system role `owner`, whatever the user's status or the
// branch's), and the target's permissions are computed as if active, so a disabled account's empty
// effective set never bypasses owner protection.
//
// ONE statement reads the target, its assignments (with roles, grants and the coverage verdict) and
// the active branches: one snapshot. It runs in the caller's withTenant transaction (spa_app, RLS
// on) and takes no lock. Mutations recheck inside their own transaction after lockRbacRevision.
import {
  type EffectivePermissions,
  effectivePermissionsOf,
  isNotWeakerThan,
  type Permission,
  SYSTEM_ROLE_KEYS,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { userBranchRoles } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { type ScopeAccess, scopedNotFound, scopePredicate } from '../rbac/scope-sql.js';

export const ROLE_ESCALATION = 'ROLE_ESCALATION';
const ASSIGNMENT = { branchId: userBranchRoles.branchId };

const rowSchema = z.strictObject({
  status: z.string().nullable(),
  assignments: z.array(
    z.strictObject({
      covered: z.boolean(),
      branch: z.strictObject({ id: z.string(), status: z.string() }).nullable(),
      role: z.strictObject({
        id: z.string(),
        systemKey: z.enum(SYSTEM_ROLE_KEYS).nullable(),
        grants: z.array(z.strictObject({ permission: z.string(), scope: z.string() })),
      }),
    }),
  ),
  activeBranchIds: z.array(z.string()),
});

export interface AccountTarget {
  readonly userId: string;
  readonly status: string;
  /** From the stored assignments, whatever the status. */
  readonly isOwner: boolean;
}

/**
 * Authorizes `actor` for an account-wide operation on `targetUserId`, or throws (see the header).
 * `access.scope` is the actor's Scope of `permission` (scopeOf(effective, permission)); `actor`
 * the actor's effective permissions (from PermissionGuard or loaded in the same transaction).
 */
export async function authorizeAccountAccess(
  tx: Tx,
  access: ScopeAccess,
  actor: EffectivePermissions,
  targetUserId: string,
): Promise<AccountTarget> {
  if (access.scope === undefined) throw new AppException(403, 'PERMISSION_DENIED');
  const id = z.uuid().safeParse(targetUserId).success ? targetUserId : null;
  const { rows } = await tx.execute(sql`
    WITH u AS (
      SELECT tenant_id, id, status FROM users WHERE id = ${id}::uuid
    ), a AS (
      SELECT user_branch_roles.role_id, user_branch_roles.branch_id, b.status AS branch_status,
             coalesce(${scopePredicate(ASSIGNMENT, access)}, false) AS covered
        FROM u
        JOIN user_branch_roles ON user_branch_roles.tenant_id = u.tenant_id
                              AND user_branch_roles.user_id = u.id
        LEFT JOIN branches b ON b.tenant_id = user_branch_roles.tenant_id
                            AND b.id = user_branch_roles.branch_id
    ), r AS (
      SELECT ro.tenant_id, ro.id, ro.system_key,
             coalesce(json_agg(json_build_object('permission', rp.permission_key, 'scope', rp.scope))
                      FILTER (WHERE rp.role_id IS NOT NULL), '[]'::json) AS grants
        FROM roles ro
        LEFT JOIN role_permissions rp ON rp.tenant_id = ro.tenant_id AND rp.role_id = ro.id
       WHERE ro.id IN (SELECT role_id FROM a)
       GROUP BY ro.tenant_id, ro.id, ro.system_key
    )
    SELECT
      (SELECT status FROM u) AS "status",
      (SELECT coalesce(json_agg(json_build_object(
                'covered', a.covered,
                'branch', CASE WHEN a.branch_id IS NULL THEN NULL
                               ELSE json_build_object('id', a.branch_id, 'status', a.branch_status) END,
                'role', json_build_object('id', r.id, 'systemKey', r.system_key, 'grants', r.grants))
              ORDER BY a.branch_id NULLS FIRST), '[]'::json)
         FROM a JOIN r ON r.id = a.role_id) AS "assignments",
      (SELECT coalesce(json_agg(id ORDER BY id), '[]'::json)
         FROM branches WHERE status = 'active' AND EXISTS (SELECT 1 FROM u)) AS "activeBranchIds"
  `);
  const parsed = rowSchema.parse(rows[0]);
  if (parsed.status === null) throw scopedNotFound();
  const { all } = access.scope;
  const covered =
    parsed.assignments.length === 0
      ? all
      : parsed.assignments.every(
          (a) => a.covered && (all || a.branch === null || a.branch.status === 'active'),
        );
  if (!covered) throw scopedNotFound();
  const isOwner = parsed.assignments.some((a) => a.role.systemKey === 'owner');
  // As if active: a disabled target keeps the authority its roles hold (see the header).
  const target = effectivePermissionsOf({
    userStatus: 'active',
    assignments: parsed.assignments.map(({ branch, role }) => ({ branch, role })),
    activeBranchIds: parsed.activeBranchIds,
  });
  if (!isNotWeakerThan(actor, { ...target, isOwner })) {
    throw new AppException(403, ROLE_ESCALATION);
  }
  return { userId: targetUserId, status: parsed.status, isOwner };
}

/** The actor's Scope access for `permission` (user.manage for account operations). */
export const accessOf = (
  userId: string,
  actor: EffectivePermissions,
  permission: Permission,
): ScopeAccess => ({ userId, scope: actor.permissions[permission] });
