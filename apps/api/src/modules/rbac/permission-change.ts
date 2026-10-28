// Audited RBAC mutations with post-commit cache invalidation (S1-08g; permissions.md §4.4, US-TEN-17;
// CLAUDE.md invariants 2, 3 and 8). Every business mutation that changes roles, role_permissions,
// user_branch_roles, a user's status or a branch's status (S1-09, S1-12, S1-13, S1-14) runs through
// PermissionChanges.apply(tenantId, change), which owns the tenant transaction so that it knows
// when COMMIT happened:
//
//   1. change.beforeLock(tx), if any: the subscriptions quota lock only (lock order of migration
//      0021 / erd.md §4: quota lock, then the RBAC revision, then RBAC rows);
//   2. lockRbacRevision(tx), before any RBAC statement: concurrent RBAC writers of the tenant queue
//      here, so the affected users read next cannot change until COMMIT;
//   3. the affected users, read BEFORE the mutation (a removed assignment is gone afterwards);
//   4. change.mutate(tx), which returns its result and its audit entries;
//   5. every audit entry through AuditWriter.record(tx, ...) in the same transaction: no entry is
//      an error, so the mutation rolls back (role/permission changes are mandatory audit events);
//   6. the affected users read again (assignments added by the mutation);
//   7. COMMIT (withTenant), and only then PermissionCache.invalidate of every affected user.
//
// A rollback (any throw: mutation, audit, SQL) never reaches step 7, so nothing is deleted for a
// change that did not happen. The deletion is best effort: when Redis fails the stale entries stay,
// and they are never served, because PermissionsService serves an entry only when its RBAC version
// equals the one read from PostgreSQL (the 0021 triggers advanced it in this transaction).
//
// Affected users of a target (all read under RLS, tenant of the transaction only):
//   role   every user holding the role at any branch or chain-wide;
//   user   that user, with or without assignments (status changes);
//   branch every user assigned at the branch, and every user with a chain-wide assignment (a
//          chain-wide `branch` grant covers all active branches, so creating or archiving one
//          changes their permissions).
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { type Tx, withTenant } from '../../platform/db/index.js';
import type { AuditWriter } from '../audit/audit-writer.js';
import type { PermissionCache } from './permission-cache.js';
import type { TenantTransaction } from './permissions.service.js';
import { CURRENT_TENANT, lockRbacRevision } from './revision-lock.js';

/** An audit entry the writer records inside a business transaction. */
export type PermissionChangeAudit = Parameters<AuditWriter['record']>[1];

/** What a change touches; the affected users are derived from these (see the header). */
export interface PermissionChangeTargets {
  readonly roleIds?: readonly string[];
  readonly userIds?: readonly string[];
  readonly branchIds?: readonly string[];
}

/** What change.mutate returns: its result and at least one audit entry. */
export interface PermissionChangeOutcome<T> {
  readonly result: T;
  readonly audit: readonly PermissionChangeAudit[];
}

export interface PermissionChange<T> {
  readonly targets: PermissionChangeTargets;
  /** Only the subscriptions quota lock, taken before the RBAC revision (lock order). */
  readonly beforeLock?: (tx: Tx) => Promise<void>;
  /** The RBAC mutation, after the revision lock; returns its result and audit entries. */
  readonly mutate: (tx: Tx) => Promise<PermissionChangeOutcome<T>>;
}

export type PermissionChangeErrorCode =
  | 'PERMISSION_CHANGE_TARGET_INVALID'
  | 'PERMISSION_CHANGE_NO_TARGET'
  | 'PERMISSION_CHANGE_UNAUDITED';

/** A programming error of the caller: stable code, fixed message, no ids. */
export class PermissionChangeError extends Error {
  override readonly name = 'PermissionChangeError';
  constructor(readonly code: PermissionChangeErrorCode) {
    super(`invalid permission change: ${code}`);
  }
}

const idList = z.array(z.uuid()).max(1_000).default([]);
const targetsSchema = z.strictObject({ roleIds: idList, userIds: idList, branchIds: idList });
type Targets = z.output<typeof targetsSchema>;

/** A Postgres uuid[] literal of validated, lowercased, distinct ids (bound as one parameter). */
const uuidArray = (ids: readonly string[]) =>
  sql`${`{${[...new Set(ids.map((id) => id.toLowerCase()))].join(',')}}`}::uuid[]`;

/**
 * The users whose effective permissions `targets` can change, read in the caller's withTenant
 * transaction `tx` (RLS; without a tenant context the statement fails). Sorted, distinct.
 */
export async function affectedUsers(tx: Tx, targets: PermissionChangeTargets): Promise<string[]> {
  const t = parseTargets(targets);
  const { rows } = await tx.execute<{ user_id: string }>(sql`
    SELECT ubr.user_id FROM user_branch_roles ubr
     WHERE ubr.tenant_id = ${CURRENT_TENANT}
       AND (ubr.role_id = ANY(${uuidArray(t.roleIds)})
            OR ubr.user_id = ANY(${uuidArray(t.userIds)})
            OR ubr.branch_id = ANY(${uuidArray(t.branchIds)})
            OR (ubr.branch_id IS NULL AND cardinality(${uuidArray(t.branchIds)}) > 0))
    UNION
    SELECT u.id FROM users u
     WHERE u.tenant_id = ${CURRENT_TENANT} AND u.id = ANY(${uuidArray(t.userIds)})
    ORDER BY 1`);
  return rows.map((row) => row.user_id);
}

function parseTargets(targets: PermissionChangeTargets): Targets {
  const parsed = targetsSchema.safeParse(targets);
  if (!parsed.success) throw new PermissionChangeError('PERMISSION_CHANGE_TARGET_INVALID');
  const t = parsed.data;
  if (t.roleIds.length + t.userIds.length + t.branchIds.length === 0) {
    throw new PermissionChangeError('PERMISSION_CHANGE_NO_TARGET');
  }
  return t;
}

export class PermissionChanges {
  constructor(
    private readonly cache: PermissionCache,
    private readonly audit: Pick<AuditWriter, 'record'>,
    private readonly db: TenantTransaction = withTenant,
  ) {}

  /**
   * Runs `change` in one transaction of `tenantId` (steps 1-6 of the header), commits, then deletes
   * the affected users' cache entries and returns the mutation's result. Any throw rolls everything
   * back (mutation and audit) and propagates; nothing is invalidated then. A failed deletion does
   * not fail the call (stale entries are never served).
   */
  async apply<T>(tenantId: string, change: PermissionChange<T>): Promise<T> {
    parseTargets(change.targets); // invalid targets fail before any database access
    const { result, affected } = await this.db(tenantId, async (tx) => {
      if (change.beforeLock) await change.beforeLock(tx);
      await lockRbacRevision(tx);
      const before = await affectedUsers(tx, change.targets);
      const outcome = await change.mutate(tx);
      if (outcome.audit.length === 0) {
        throw new PermissionChangeError('PERMISSION_CHANGE_UNAUDITED');
      }
      for (const entry of outcome.audit) await this.audit.record(tx, entry);
      const after = await affectedUsers(tx, change.targets);
      return { result: outcome.result, affected: [...new Set([...before, ...after])] };
    });
    await this.cache.invalidate(tenantId, affected); // after COMMIT; never throws
    return result;
  }
}
