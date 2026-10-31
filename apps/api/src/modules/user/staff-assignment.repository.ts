// Staff assignment authorization and diff (S1-13d; permissions.md §4.3, §6; erd.md "Thứ tự khóa";
// CLAUDE.md invariants 2, 3). Transaction-level helpers: the CALLER owns the transaction and has
// already taken the subscription lock (when it needs one) and then lockRbacRevision(tx); nothing
// here opens a transaction or locks. Creation passes no target; replacement passes the user id.
//
// - Scope before authority: every proposed location must be inside the actor's user.manage scope
//   (an active branch it covers; chain-wide only for `all`) or the call is 404, whatever the roles;
//   only then canAssign (grants, owner role) and the current authority are judged (403).
// - Replacement is SCOPED (§4.3): only assignments in the actor's writable scope are replaced;
//   every other stored assignment (other branches, chain-wide, archived) is kept untouched. A target
//   with nothing writable is invisible: 404.
// - Removing or changing a current assignment needs the same right as granting it (canAssign on the
//   stored role at its location) and an actor not weaker than the removed authority, computed AS IF
//   ACTIVE so an invited/disabled target keeps its stored strength. Owner status comes from ALL
//   stored assignments, so a hidden owner assignment cannot be bypassed.
// - The owner role exists only chain-wide (the database trigger also refuses it); a role id that is
//   missing or belongs to another tenant (RLS) is a 404, like a branch.
import {
  canAssign,
  coversAt,
  type EffectivePermissions,
  effectivePermissionsOf,
  isNotWeakerThan,
  type RoleGrants,
  SYSTEM_ROLE_KEYS,
  type EscalationVerdict,
} from '@spamkt/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { userBranchRoles } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ROLE_ESCALATION } from '../auth/account-access.repository.js';
import { scopedNotFound } from '../rbac/scope-sql.js';

export interface Assignment {
  readonly branchId: string | null;
  readonly roleId: string;
}
export interface RoleInfo extends RoleGrants {
  readonly id: string;
}
export interface StoredAssignment extends Assignment {
  readonly id: string;
  readonly branchStatus: string | null;
  readonly role: RoleInfo;
}
export interface TargetAssignments {
  readonly userId: string;
  readonly status: string;
  /** From every stored assignment, whatever the user's or branch's status. */
  readonly isOwner: boolean;
  readonly assignments: readonly StoredAssignment[];
  readonly activeBranchIds: readonly string[];
}
export interface AssignmentDiff {
  readonly add: readonly Assignment[];
  readonly remove: readonly StoredAssignment[];
  readonly keep: readonly StoredAssignment[];
}

const rolesSchema = z.array(
  z.strictObject({
    id: z.string(),
    systemKey: z.enum(SYSTEM_ROLE_KEYS).nullable(),
    grants: z.array(z.strictObject({ permission: z.string(), scope: z.string() })),
  }),
);
const rowsSchema = z.array(
  z.strictObject({
    id: z.string(),
    branchId: z.string().nullable(),
    roleId: z.string(),
    branchStatus: z.string().nullable(),
  }),
);

/** The roles that exist in this tenant among `ids` (RLS hides every other tenant's). */
export async function loadRoles(tx: Tx, ids: readonly string[]): Promise<Map<string, RoleInfo>> {
  const list = [...new Set(ids)].filter((id) => z.uuid().safeParse(id).success);
  if (list.length === 0) return new Map();
  const { rows } = await tx.execute(sql`
    SELECT ro.id::text AS "id", ro.system_key AS "systemKey",
           coalesce(json_agg(json_build_object('permission', rp.permission_key, 'scope', rp.scope))
                    FILTER (WHERE rp.role_id IS NOT NULL), '[]'::json) AS "grants"
      FROM roles ro
      LEFT JOIN role_permissions rp ON rp.tenant_id = ro.tenant_id AND rp.role_id = ro.id
     WHERE ro.id IN (${sql.join(
       list.map((id) => sql`${id}::uuid`),
       sql`, `,
     )})
     GROUP BY ro.tenant_id, ro.id, ro.system_key`);
  return new Map(rolesSchema.parse(rows).map((role) => [role.id, role]));
}

/** The target's stored assignments with roles and branch status, or undefined when no such user. */
export async function loadTargetAssignments(
  tx: Tx,
  userId: string,
): Promise<TargetAssignments | undefined> {
  if (!z.uuid().safeParse(userId).success) return undefined;
  const { rows: users } = await tx.execute<{ id: string; status: string }>(
    sql`SELECT id::text AS id, status FROM users WHERE id = ${userId}::uuid`,
  );
  const user = users[0];
  if (user === undefined) return undefined;
  const { rows } = await tx.execute(sql`
    SELECT ubr.id::text AS "id", ubr.branch_id::text AS "branchId", ubr.role_id::text AS "roleId",
           b.status AS "branchStatus"
      FROM user_branch_roles ubr
      LEFT JOIN branches b ON b.tenant_id = ubr.tenant_id AND b.id = ubr.branch_id
     WHERE ubr.user_id = ${user.id}::uuid
     ORDER BY ubr.branch_id NULLS FIRST`);
  const stored = rowsSchema.parse(rows);
  const roles = await loadRoles(
    tx,
    stored.map((a) => a.roleId),
  );
  const assignments = stored.map((a) => ({ ...a, role: roles.get(a.roleId)! }));
  return {
    userId: user.id,
    status: user.status,
    isOwner: assignments.some((a) => a.role.systemKey === 'owner'),
    assignments,
    activeBranchIds: await activeBranchIds(tx),
  };
}

async function activeBranchIds(tx: Tx): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT id::text AS id FROM branches WHERE status = 'active' ORDER BY id`,
  );
  return rows.map((r) => r.id);
}

const keyOf = (branchId: string | null) => branchId ?? '*';

/**
 * add / remove / keep between the stored assignments inside the writable set and the proposed
 * ones; stored assignments outside it appear nowhere. A role change at one location is a remove
 * plus an add of that location (one role per location). Throws 400 INVALID_ASSIGNMENTS on a
 * duplicate proposed location.
 */
export function diffAssignments(
  stored: readonly StoredAssignment[],
  proposed: readonly Assignment[],
  isWritable: (a: StoredAssignment) => boolean,
): AssignmentDiff {
  const wanted = new Map(proposed.map((a) => [keyOf(a.branchId), a]));
  if (wanted.size !== proposed.length) throw new AppException(400, 'INVALID_ASSIGNMENTS');
  const current = stored.filter(isWritable);
  const have = new Map(current.map((a) => [keyOf(a.branchId), a]));
  return {
    add: proposed.filter((a) => have.get(keyOf(a.branchId))?.roleId !== a.roleId),
    remove: current.filter((a) => wanted.get(keyOf(a.branchId))?.roleId !== a.roleId),
    keep: current.filter((a) => wanted.get(keyOf(a.branchId))?.roleId === a.roleId),
  };
}

function refuse(verdict: EscalationVerdict): void {
  if (verdict.ok) return;
  if (verdict.reason === 'PERMISSION_DENIED') throw new AppException(403, 'PERMISSION_DENIED');
  if (verdict.reason === 'OUTSIDE_SCOPE') throw scopedNotFound();
  throw new AppException(403, ROLE_ESCALATION);
}

export interface AssignmentChange {
  /** Absent for creation (a new invited user with no stored assignments). */
  readonly target: TargetAssignments | undefined;
  readonly diff: AssignmentDiff;
}

/**
 * Authorizes setting the assignments of `targetUserId` (undefined: creating a new staff member) to
 * `proposed` within the actor's writable scope and returns the diff to apply (see the header).
 * `actor` must be loaded in this transaction AFTER the locks. Throws 403 PERMISSION_DENIED /
 * ROLE_ESCALATION, 404 for anything outside the scope or tenant, 400 INVALID_ASSIGNMENTS.
 */
export async function authorizeAssignments(
  tx: Tx,
  actor: EffectivePermissions,
  targetUserId: string | undefined,
  proposed: readonly Assignment[],
): Promise<AssignmentChange> {
  const manage = actor.permissions['user.manage'];
  if (manage === undefined) throw new AppException(403, 'PERMISSION_DENIED');
  const target =
    targetUserId === undefined ? undefined : await loadTargetAssignments(tx, targetUserId);
  if (targetUserId !== undefined && target === undefined) throw scopedNotFound();
  const isWritable = (a: StoredAssignment) =>
    manage.all ||
    (a.branchId !== null && a.branchStatus === 'active' && coversAt(manage, 'branch', a.branchId));
  const stored = target?.assignments ?? [];
  if (target !== undefined && !manage.all && !stored.some(isWritable)) throw scopedNotFound();
  // Scope first: proposed branches must exist (this tenant), be active and be covered.
  const branchIds = new Set(await activeBranchIds(tx));
  for (const { branchId } of proposed) {
    if (branchId !== null && !branchIds.has(branchId)) throw scopedNotFound();
    refuse(
      coversAt(manage, 'branch', branchId) ? { ok: true } : { ok: false, reason: 'OUTSIDE_SCOPE' },
    );
  }
  const diff = diffAssignments(stored, proposed, isWritable);
  const roles = await loadRoles(
    tx,
    proposed.map((a) => a.roleId),
  );
  const isOwner = target?.isOwner ?? false;
  for (const { branchId, roleId } of diff.add) {
    const role = roles.get(roleId);
    if (role === undefined) throw scopedNotFound();
    refuse(canAssign(actor, { role, location: branchId, target: { isOwner } }));
    if (role.systemKey === 'owner' && branchId !== null) {
      throw new AppException(400, 'OWNER_ROLE_CHAIN_WIDE_ONLY');
    }
  }
  // What the actor takes away it must have been able to give, and not be weaker than it.
  for (const removed of diff.remove) {
    refuse(
      canAssign(actor, { role: removed.role, location: removed.branchId, target: { isOwner } }),
    );
  }
  if (diff.remove.length > 0 && target !== undefined) {
    const affected = effectivePermissionsOf({
      userStatus: 'active', // as if active: a disabled/invited target keeps its stored strength
      assignments: diff.remove.map((a) => ({
        branch: a.branchId === null ? null : { id: a.branchId, status: a.branchStatus ?? 'active' },
        role: { id: a.role.id, systemKey: a.role.systemKey, grants: a.role.grants },
      })),
      activeBranchIds: target.activeBranchIds,
    });
    if (!isNotWeakerThan(actor, { ...affected, isOwner: affected.isOwner || isOwner })) {
      throw new AppException(403, ROLE_ESCALATION);
    }
  }
  return { target, diff };
}

/** Applies a diff: removals first (one role per location), then additions. */
export async function applyAssignmentDiff(
  tx: Tx,
  tenantId: string,
  userId: string,
  diff: AssignmentDiff,
  createdBy: string,
): Promise<void> {
  if (diff.remove.length > 0) {
    await tx.delete(userBranchRoles).where(
      and(
        eq(userBranchRoles.userId, userId),
        inArray(
          userBranchRoles.id,
          diff.remove.map((a) => a.id),
        ),
      ),
    );
  }
  if (diff.add.length > 0) {
    await tx
      .insert(userBranchRoles)
      .values(
        diff.add.map(({ branchId, roleId }) => ({ tenantId, userId, branchId, roleId, createdBy })),
      );
  }
}
