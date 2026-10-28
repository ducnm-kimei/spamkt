// Effective permission inputs (S1-08d; permissions.md §4, erd.md §4 rbac_revisions; CLAUDE.md
// invariants 1-3). loadPermissionInputs(tx, userId) reads, inside the CALLER'S withTenant
// transaction (spa_app, RLS on), everything effectivePermissionsOf (@spamkt/shared, S1-08a) needs
// for one user, plus the tenant's durable RBAC revision that the cache (S1-08f) tags them with.
// It never opens a connection, a transaction or a savepoint, and never locks: readers do not take
// lockRbacRevision (that is the writers' mutex, migration 0021 "LOCK ORDER").
//
// ONE STATEMENT, ONE SNAPSHOT: the revision, the user's status, the assignments with their roles,
// grants and branch status, and the active branch ids come from a single SELECT. Under READ
// COMMITTED every statement takes its own snapshot, so separate queries could pair a revision read
// before a committed RBAC change with grants read after it (or the reverse) and cache stale grants
// under a fresh revision. All CTEs and sub-selects of one statement share that statement's
// snapshot, and every RBAC change advances the revision in the same transaction (0021 triggers),
// so the revision returned is exactly the one in force for the grants returned.
//
// Tenant: every table is read under RLS (app.tenant_id of tx; without it the statement fails,
// never returns rows), and every join also matches tenant_id, so no row of another tenant can be
// paired with this tenant's. rbac_revisions is filtered on current_setting('app.tenant_id')
// without missing_ok. A user id of another tenant reads as an unknown user (undefined).
//
// Eligibility is NOT decided here: assignments at archived branches, inactive users and invalid
// grants are returned as stored and effectivePermissionsOf drops them (one rule, S1-08a). Grants
// stay raw strings for the shared catalogue schemas to check. Anything structurally unexpected
// (non-uuid ids, an unknown system role key, a non-numeric revision) fails closed: the whole read
// throws PermissionInputsError and no permission is computed from it.
import {
  type EffectivePermissions,
  type EffectivePermissionsInput,
  effectivePermissionsOf,
  SYSTEM_ROLE_KEYS,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';

/** Stable code, fixed message: never the user id, a grant or the driver's text. */
export class PermissionInputsError extends Error {
  override readonly name = 'PermissionInputsError';
  readonly code = 'PERMISSION_INPUTS_INVALID';
  constructor() {
    super('the stored permission inputs are malformed; no permission is granted');
  }
}

/** A user's permission inputs and the revision they were read at (same snapshot). */
export interface PermissionInputs extends EffectivePermissionsInput {
  /** rbac_revisions.revision of the tenant; 0 when the tenant has no row yet (erd.md §4). */
  readonly revision: number;
}

const uuid = z.uuid();

const snapshotSchema = z.strictObject({
  // bigint arrives as a string; no row = 0. Safe integers only (compared for equality).
  revision: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,15})$/)
    .transform(Number)
    .pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)),
  user_status: z.string().nullable(),
  assignments: z.array(
    z.strictObject({
      branch: z.strictObject({ id: uuid, status: z.string() }).nullable(),
      role: z.strictObject({
        id: uuid,
        systemKey: z.enum(SYSTEM_ROLE_KEYS).nullable(),
        grants: z.array(z.strictObject({ permission: z.string(), scope: z.string() })),
      }),
    }),
  ),
  active_branch_ids: z.array(uuid),
});

/**
 * Reads user `userId`'s permission inputs and the tenant's RBAC revision in one statement of the
 * caller's withTenant transaction `tx`. Returns undefined when the user does not exist in the
 * transaction's tenant (including a malformed id or another tenant's user). Throws
 * PermissionInputsError when the stored data is malformed.
 */
export async function loadPermissionInputs(
  tx: Tx,
  userId: string,
): Promise<PermissionInputs | undefined> {
  if (!uuid.safeParse(userId).success) return undefined;
  const { rows } = await tx.execute(sql`
    WITH a AS (
      SELECT ubr.tenant_id, ubr.role_id, ubr.branch_id, b.status AS branch_status
        FROM user_branch_roles ubr
        LEFT JOIN branches b ON b.tenant_id = ubr.tenant_id AND b.id = ubr.branch_id
       WHERE ubr.user_id = ${userId}::uuid
    ), r AS (
      SELECT ro.tenant_id, ro.id, ro.system_key,
             coalesce(json_agg(json_build_object('permission', rp.permission_key, 'scope', rp.scope)
                        ORDER BY rp.permission_key) FILTER (WHERE rp.role_id IS NOT NULL),
                      '[]'::json) AS grants
        FROM roles ro
        LEFT JOIN role_permissions rp ON rp.tenant_id = ro.tenant_id AND rp.role_id = ro.id
       WHERE (ro.tenant_id, ro.id) IN (SELECT tenant_id, role_id FROM a)
       GROUP BY ro.tenant_id, ro.id, ro.system_key
    )
    SELECT
      coalesce((SELECT revision FROM rbac_revisions
                 WHERE tenant_id = current_setting('app.tenant_id')::uuid), 0)::text AS revision,
      (SELECT status FROM users WHERE id = ${userId}::uuid) AS user_status,
      (SELECT coalesce(json_agg(json_build_object(
                'branch', CASE WHEN a.branch_id IS NULL THEN NULL
                               ELSE json_build_object('id', a.branch_id, 'status', a.branch_status) END,
                'role', json_build_object('id', r.id, 'systemKey', r.system_key, 'grants', r.grants))
              ORDER BY a.branch_id NULLS FIRST), '[]'::json)
         FROM a JOIN r ON r.tenant_id = a.tenant_id AND r.id = a.role_id) AS assignments,
      (SELECT coalesce(json_agg(id ORDER BY id), '[]'::json)
         FROM branches WHERE status = 'active') AS active_branch_ids
  `);
  const parsed = snapshotSchema.safeParse(rows[0]);
  if (!parsed.success) throw new PermissionInputsError();
  const { revision, user_status, assignments, active_branch_ids } = parsed.data;
  if (user_status === null) return undefined;
  return {
    revision,
    userStatus: user_status,
    assignments,
    activeBranchIds: active_branch_ids,
  };
}

/** The user's effective permissions computed by the shared evaluator, with the revision read. */
export async function loadEffectivePermissions(
  tx: Tx,
  userId: string,
): Promise<{ revision: number; effective: EffectivePermissions } | undefined> {
  const inputs = await loadPermissionInputs(tx, userId);
  if (inputs === undefined) return undefined;
  return { revision: inputs.revision, effective: effectivePermissionsOf(inputs) };
}
