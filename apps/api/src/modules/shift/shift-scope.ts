// S5-05a; CLAUDE.md invariants 1, 2, 3. Call inside withTenant on freshly loaded permissions.
import { scopeOf, type EffectivePermissions } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { isUuid, requireAny } from '../booking/booking-access.js';

type Key = 'shift.manage' | 'shift.register' | 'shift.view';
export const requireShiftKey = (p: EffectivePermissions, key: Key): void => requireAny(p, [key]);

/** A broader grant at another branch must not broaden an own grant at this branch. */
export function shiftOnlyUserId(p: EffectivePermissions, branchId: string, userId: string) {
  const scope = scopeOf(p, 'shift.view');
  return scope?.all || scope?.branchIds.some((id) => id.toLowerCase() === branchId.toLowerCase())
    ? undefined
    : userId;
}

export async function shiftBranchCovered(
  tx: Tx,
  userId: string,
  effective: EffectivePermissions,
  branchId: string,
  key: Key,
): Promise<boolean> {
  if (!isUuid(branchId)) return false;
  const scope = scopeOf(effective, key);
  if (scope === undefined) return false;
  const own = (key === 'shift.view' || key === 'shift.register') && scope.own;
  const { rows } = await tx.execute(sql`SELECT 1 FROM branches b
    WHERE b.id = ${branchId}::uuid AND b.status = 'active' AND (${scope.all}::boolean
      OR b.id = ANY(${sql.param(scope.branchIds)}::uuid[])
      OR (${own}::boolean AND EXISTS (SELECT 1 FROM user_branch_roles r
        JOIN role_permissions rp ON rp.tenant_id = r.tenant_id AND rp.role_id = r.role_id
          AND rp.permission_key = ${key}
        WHERE r.tenant_id = b.tenant_id AND r.user_id = ${userId}::uuid
          AND (r.branch_id = b.id OR r.branch_id IS NULL))))`);
  return rows.length > 0;
}

export async function timeOffAccess(
  tx: Tx,
  userId: string,
  effective: EffectivePermissions,
  branchId: string,
): Promise<{ manage: boolean; register: boolean }> {
  const manage = await shiftBranchCovered(tx, userId, effective, branchId, 'shift.manage');
  const registerCovered = await shiftBranchCovered(
    tx,
    userId,
    effective,
    branchId,
    'shift.register',
  );
  const register =
    registerCovered &&
    (
      await tx.execute(sql`SELECT 1 FROM branch_performers p
      WHERE p.branch_id = ${branchId}::uuid AND p.user_id = ${userId}::uuid
        AND p.status = 'active'`)
    ).rows.length > 0;
  return { manage, register };
}
