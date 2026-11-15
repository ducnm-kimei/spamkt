// S4-05c; permissions.md §5, §7.2 item 3; CLAUDE.md invariants 1, 2. Permission and branch
// coverage checks of the booking module, on permissions re-read inside the caller's withTenant.
// Missing permission: 403; a scope too small for a tenant-wide write (needs `all`): 403; a branch
// outside the scope, archived, of another tenant (RLS) or a malformed id: false (the caller's 404).
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';

type Effective = shared.EffectivePermissions;
/** Who may read the service catalogue: any one of these, at any scope. */
export const CATALOGUE_READERS = [
  'booking.settings',
  'appointment.view',
  'appointment.create',
] as const satisfies readonly shared.Permission[];
const APPOINTMENT_READERS = ['appointment.view', 'appointment.create'] as const;
const denied = () => new AppException(403, PERMISSION_DENIED);
export const isUuid = (id: string) => z.uuid().safeParse(id).success;

/** The caller's effective permissions in this transaction (401 when the user is gone). */
export async function effectiveOf(tx: Tx, userId: string): Promise<Effective> {
  const loaded = await loadEffectivePermissions(tx, userId);
  if (loaded === undefined)
    throw new AppException(401, shared.AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
  return loaded.effective;
}

/** 403 unless at least one of `keys` is granted (any scope). */
export function requireAny(p: Effective, keys: readonly shared.Permission[]): void {
  if (!keys.some((key) => shared.scopeOf(p, key) !== undefined)) throw denied();
}

/** 403 unless `key` is granted chain-wide (`all`): tenant-wide configuration. */
export function requireAllScope(p: Effective, key: shared.Permission): void {
  if (shared.scopeOf(p, key)?.all !== true) throw denied();
}

/**
 * Whether the active branch `branchId` of this tenant is covered: booking.settings `all` or the
 * branch in its branch set; with `readers`, also appointment.view/create `all`, the branch in
 * their branch set, or (`assigned`/`own`) a role of the caller at that branch or chain-wide.
 */
export async function branchCovered(
  tx: Tx,
  userId: string,
  p: Effective,
  branchId: string,
  readers: boolean,
): Promise<boolean> {
  if (!isUuid(branchId)) return false;
  const scopes = [
    shared.scopeOf(p, 'booking.settings'),
    ...(readers ? APPOINTMENT_READERS.map((key) => shared.scopeOf(p, key)) : []),
  ].filter((s): s is shared.Scope => s !== undefined);
  if (scopes.length === 0) return false;
  const all = scopes.some((s) => s.all);
  const ids = [...new Set(scopes.flatMap((s) => s.branchIds))];
  // booking.settings has no assigned/own scope (permissions.md §3 rule 7): readers only.
  const related = readers && scopes.some((s) => s.assigned || s.own);
  const { rows } = await tx.execute(sql`SELECT 1 FROM branches b
    WHERE b.id = ${branchId}::uuid AND b.status = 'active' AND (${all}::boolean
      OR b.id = ANY(${sql.param(ids)}::uuid[])
      OR (${related}::boolean AND EXISTS (SELECT 1 FROM user_branch_roles r
        WHERE r.tenant_id = b.tenant_id AND r.user_id = ${userId}::uuid
          AND (r.branch_id = b.id OR r.branch_id IS NULL))))`);
  return rows.length > 0;
}
