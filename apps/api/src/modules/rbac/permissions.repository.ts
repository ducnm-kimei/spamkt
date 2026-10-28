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
// stay raw strings for the shared catalogue schemas to check, and branch ids for its uuid check.
// Fail closed PER ITEM: a malformed stored assignment, grant or branch id (a role id that is not a
// string, an unknown system role key) is dropped alone and grants nothing, so one bad row never
// locks the whole tenant out. Only a row of the wrong shape (no revision, a non-numeric revision)
// throws PermissionInputsError, and then no permission is computed at all.
import {
  type EffectivePermissions,
  type EffectivePermissionsInput,
  effectivePermissionsOf,
  SYSTEM_ROLE_KEYS,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { CURRENT_TENANT } from './revision-lock.js';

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

/** What Postgres accepts as a uuid literal in canonical form (any version / variant nibble). */
const PG_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The row itself: its shape is fixed by the statement, so a mismatch is corruption (throws). */
const rowSchema = z.strictObject({
  // bigint arrives as a string; no row = 0. Safe integers only (compared for equality).
  revision: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,15})$/)
    .transform(Number)
    .pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)),
  userStatus: z.string(),
  assignments: z.array(z.unknown()),
  activeBranchIds: z.array(z.unknown()),
});

/** One stored item: a malformed one is dropped alone (fail closed per item, as in S1-08a). */
const grantSchema = z.strictObject({ permission: z.string(), scope: z.string() });
const assignmentSchema = z.strictObject({
  branch: z.strictObject({ id: z.string(), status: z.string() }).nullable(),
  role: z.strictObject({
    id: z.string(),
    systemKey: z.enum(SYSTEM_ROLE_KEYS).nullable(),
    grants: z.array(z.unknown()),
  }),
});

/** The items of `list` that `schema` accepts; the others are dropped. */
const kept = <T>(list: readonly unknown[], schema: z.ZodType<T>): T[] =>
  list.flatMap((item) => {
    const parsed = schema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });

/**
 * Reads user `userId`'s permission inputs and the tenant's RBAC revision in one statement of the
 * caller's withTenant transaction `tx`; the statement always runs, so a transaction without a
 * tenant context fails whatever the id. Returns undefined when the user does not exist in the
 * transaction's tenant (another tenant's user, an id that is no uuid). Malformed stored items
 * (branch ids, roles, grants) are dropped one by one and grant nothing; only a row of the wrong
 * shape throws PermissionInputsError.
 */
export async function loadPermissionInputs(
  tx: Tx,
  userId: string,
): Promise<PermissionInputs | undefined> {
  // Not a uuid: NULL matches no user, but the statement (and its tenant check) still runs.
  const id = PG_UUID.test(userId) ? userId : null;
  const { rows } = await tx.execute(sql`
    WITH u AS (
      SELECT tenant_id, id, status FROM users WHERE id = ${id}::uuid
    ), a AS (
      SELECT ubr.tenant_id, ubr.role_id, ubr.branch_id, b.status AS branch_status
        FROM u
        JOIN user_branch_roles ubr ON ubr.tenant_id = u.tenant_id AND ubr.user_id = u.id
        LEFT JOIN branches b ON b.tenant_id = ubr.tenant_id AND b.id = ubr.branch_id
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
      coalesce((SELECT revision FROM rbac_revisions WHERE tenant_id = ${CURRENT_TENANT}), 0)::text
        AS "revision",
      (SELECT status FROM u) AS "userStatus",
      (SELECT coalesce(json_agg(json_build_object(
                'branch', CASE WHEN a.branch_id IS NULL THEN NULL
                               ELSE json_build_object('id', a.branch_id, 'status', a.branch_status) END,
                'role', json_build_object('id', r.id, 'systemKey', r.system_key, 'grants', r.grants))
              ORDER BY a.branch_id NULLS FIRST), '[]'::json)
         FROM a JOIN r ON r.tenant_id = a.tenant_id AND r.id = a.role_id) AS "assignments",
      (SELECT coalesce(json_agg(id ORDER BY id), '[]'::json)
         FROM branches WHERE status = 'active' AND EXISTS (SELECT 1 FROM u)) AS "activeBranchIds"
  `);
  const row = rows[0] as { userStatus?: unknown } | undefined;
  if (row !== undefined && row.userStatus === null) return undefined; // unknown before any parse
  const parsed = rowSchema.safeParse(row);
  if (!parsed.success) throw new PermissionInputsError();
  return {
    ...parsed.data,
    assignments: kept(parsed.data.assignments, assignmentSchema).map(({ branch, role }) => ({
      branch,
      role: { ...role, grants: kept(role.grants, grantSchema) },
    })),
    activeBranchIds: kept(parsed.data.activeBranchIds, z.string()),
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

/**
 * The tenant's current durable RBAC revision (0 before its first RBAC write) in the caller's
 * withTenant transaction: one primary-key read, what a cached entry is validated against (S1-08f).
 * Fails without a tenant context; a malformed value throws PermissionInputsError.
 */
export async function readRbacRevision(tx: Tx): Promise<number> {
  const { rows } = await tx.execute(sql`
    SELECT coalesce((SELECT revision FROM rbac_revisions WHERE tenant_id = ${CURRENT_TENANT}), 0)::text
      AS "revision"
  `);
  const parsed = rowSchema.shape.revision.safeParse((rows[0] as { revision?: unknown })?.revision);
  if (!parsed.success) throw new PermissionInputsError();
  return parsed.data;
}
