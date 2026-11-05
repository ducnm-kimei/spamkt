// Authorizing a role change against EVERY current holder (S1-14c; permissions.md §4.3, §6;
// erd.md "Thứ tự khóa"; CLAUDE.md invariants 2, 3). Transaction-level helper for S1-14f: the CALLER
// owns the transaction, has taken lockRbacRevision(tx) and loaded `actor` afterwards; nothing here
// opens a transaction or locks. Roles are tenant-wide definitions, but editing one changes the
// rights of everybody holding it, so the actor must be able to have granted AND to manage each
// holder, whether the holder is invited, disabled, chain-wide or out of the actor's sight
// (evaluated AS IF ACTIVE). The strength comparison (authorizeAccountAccess) counts the holder's
// assignments at ACTIVE branches only; assignments at archived branches are not part of it, but the
// per-role canAssign check below still runs over every stored location, archived ones included.
//
// Order: role.manage present (403) -> role exists in the tenant (404) -> system role (403
// SYSTEM_ROLE_IMMUTABLE, owner included) -> the NEW grants are valid (422 INVALID_GRANT, whether or
// not the role has holders, judged on the WHOLE new list so whole-role rules such as chat.send
// within chat.view apply; deltas below skip them; old stored grants never block a repair) -> SCOPE for all holders (role.manage covers every
// location; user.manage covers every holder's whole account: 404, no hidden holder is disclosed)
// -> AUTHORITY (403 ROLE_ESCALATION): the actor is not weaker than any holder, and canAssign
// accepts the OLD and the NEW grants at every stored location (so a edit can neither raise nor
// lower the rights of someone the actor could not have granted), plus canGrantRole's own rules.
// An unused role needs role.manage and canGrantRole only.
import {
  canAssign,
  canGrantRole,
  coversAt,
  type EffectivePermissions,
  ROLE_ERROR_CODES,
  scopeOf,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { authorizeAccountAccess, ROLE_ESCALATION } from '../auth/account-access.repository.js';
import { loadRoles } from '../user/staff-assignment.repository.js';
import { scopedNotFound } from './scope-sql.js';

export interface RoleChangeAuthorization {
  /** Distinct holders (any status, any location): invalidate their permission caches after commit. */
  readonly affectedUserIds: readonly string[];
}

type NewGrants = Parameters<typeof canGrantRole>[1]['next'];
type Verdict = ReturnType<typeof canGrantRole>;

/**
 * What an edit actually changes, when it is not a full replacement: `checked` are the grants that
 * are NEW or whose scope changed (the actor must be able to grant them), `old` are the stored
 * grants removed or replaced (the actor must be able to have granted them). Unchanged grants are
 * not re-checked: a rename needs neither.
 */
export interface RoleGrantDelta {
  readonly checked: NewGrants;
  readonly old: NewGrants;
}

/** Throws the API error of a refusing canGrantRole / canAssign verdict (no-op when allowed). */
export function refuse(verdict: Verdict): void {
  if (verdict.ok) return;
  switch (verdict.reason) {
    case 'PERMISSION_DENIED':
      throw new AppException(403, 'PERMISSION_DENIED');
    case 'OUTSIDE_SCOPE':
      throw scopedNotFound();
    case 'SYSTEM_ROLE':
      throw new AppException(403, 'SYSTEM_ROLE_IMMUTABLE');
    case 'INVALID_GRANT':
    case 'OWNER_ONLY':
      throw new AppException(422, ROLE_ERROR_CODES.INVALID_GRANT);
    default:
      throw new AppException(403, ROLE_ESCALATION);
  }
}

const holdersSchema = z.array(
  z.strictObject({ userId: z.string(), branchId: z.string().nullable() }),
);

/**
 * Throws unless `actor` may change role `roleId` to `next` for all its holders (see the header);
 * returns the holders to refresh. `actor` is the actor's effective permissions of this transaction.
 */
export async function authorizeRoleChange(
  tx: Tx,
  actorId: string,
  actor: EffectivePermissions,
  roleId: string,
  next: NewGrants,
  delta?: RoleGrantDelta,
): Promise<RoleChangeAuthorization> {
  const manage = actor.permissions['role.manage'];
  if (manage === undefined) throw new AppException(403, 'PERMISSION_DENIED');
  const role = (await loadRoles(tx, [roleId])).get(
    z.uuid().safeParse(roleId).success ? roleId.toLowerCase() : roleId,
  );
  if (role === undefined) throw scopedNotFound();
  if (role.systemKey !== null) throw new AppException(403, 'SYSTEM_ROLE_IMMUTABLE');
  // Plain validity of the new grants first (no holders, so no scope or authority verdict here).
  const shape = canGrantRole(actor, { current: { systemKey: null }, next, locations: [] });
  if (!shape.ok && (shape.reason === 'INVALID_GRANT' || shape.reason === 'OWNER_ONLY')) {
    refuse(shape);
  }
  const { rows } = await tx.execute(sql`
    SELECT user_id::text AS "userId", branch_id::text AS "branchId"
      FROM user_branch_roles WHERE role_id = ${role.id}::uuid
     ORDER BY user_id, branch_id NULLS FIRST`);
  const holders = holdersSchema.parse(rows);
  const locations = [...new Set(holders.map((h) => h.branchId))];
  // Unused: no holder to protect. Used: scope for every holder before any authority verdict.
  if (holders.length === 0) {
    refuse(
      canGrantRole(actor, {
        current: { systemKey: null },
        next: delta?.checked ?? next,
        locations,
        partial: delta !== undefined,
      }),
    );
    return { affectedUserIds: [] };
  }
  const userManage = scopeOf(actor, 'user.manage');
  if (userManage === undefined) throw new AppException(403, 'PERMISSION_DENIED');
  if (locations.some((location) => !coversAt(manage, 'branch', location))) throw scopedNotFound();
  const userIds = [...new Set(holders.map((h) => h.userId))];
  const owners = new Map<string, boolean>();
  let weaker: AppException | undefined;
  for (const userId of userIds) {
    try {
      const target = await authorizeAccountAccess(
        tx,
        { userId: actorId, scope: userManage },
        actor,
        userId,
      );
      owners.set(userId, target.isOwner);
    } catch (error) {
      // 403 is an authority verdict: keep looking so a 404 (scope) of a later holder wins.
      if (!(error instanceof AppException) || error.getStatus() !== 403) throw error;
      weaker ??= error;
    }
  }
  if (weaker !== undefined) throw weaker;
  const checked = delta?.checked ?? next;
  // A delta is only part of the role: the whole-role rules were judged on `next` above.
  const partial = delta !== undefined;
  refuse(canGrantRole(actor, { current: { systemKey: null }, next: checked, locations, partial }));
  for (const { userId, branchId } of holders) {
    const target = { isOwner: owners.get(userId) === true };
    const oldRole = delta === undefined ? role : { systemKey: null, grants: delta.old };
    if (delta === undefined || delta.old.length > 0) {
      // Always partial: a stored role breaking a whole-role rule (chat.send within chat.view) must
      // still have each old grant judged for escalation, not be waved through as INVALID_GRANT.
      const old = canAssign(actor, { role: oldRole, location: branchId, target, partial: true });
      // A stored invalid or owner-only grant is dropped by the resolver: it must not block a repair.
      if (!old.ok && old.reason !== 'INVALID_GRANT' && old.reason !== 'OWNER_ONLY') refuse(old);
    }
    refuse(
      canAssign(actor, {
        role: { systemKey: null, grants: checked },
        location: branchId,
        target,
        partial,
      }),
    );
  }
  return { affectedUserIds: userIds };
}
