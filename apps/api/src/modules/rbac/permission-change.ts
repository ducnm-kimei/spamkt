// Audited RBAC mutations with post-commit cache invalidation (S1-08g; permissions.md §4.4, US-TEN-17;
// CLAUDE.md invariants 2, 3 and 8). Every business mutation that changes roles, role_permissions,
// user_branch_roles, a user's status or a branch's status (S1-09, S1-12, S1-13, S1-14) runs through
// PermissionChanges.apply(tenantId, change), which owns the tenant transaction so that it knows
// when COMMIT happened:
//
//   1. with `lockQuota: true`, the tenant's subscriptions row FOR UPDATE (the quota lock), handed
//      to mutate (only such a change's mutate takes a quota: a missing flag does not compile);
//      nothing else runs before step 2 (lock order of migrations 0021/0022, erd.md §4: quota
//      lock, then the RBAC revision, then RBAC rows);
//   2. lockRbacRevision(tx), before any RBAC read or write: concurrent RBAC writers of the tenant
//      queue here, so the affected users read next cannot change until COMMIT;
//   3. the affected users of change.targets, read BEFORE the mutation (removals are gone after);
//   4. change.mutate(tx[, quota]), which returns its result, its audit entries and the targets it
//      created or resolved itself (a new branch or role id); the union stays within the cap;
//   5. the audit entries, checked against the change kind (KIND_RULES: allowed actions, object id
//      among the kind's target list, EVERY id of that list audited at least once) and recorded
//      through AuditWriter.record(tx, ...) in the same transaction; none, a partial or an
//      unrelated one is PERMISSION_CHANGE_UNAUDITED and the whole change rolls back
//      (role/permission changes are mandatory audit events). Other events of the operation (e.g.
//      auth.session_revoked when disabling a user) are recorded by mutate itself;
//   6. the affected users of change.targets plus mutate's targets, read again (additions);
//   7. COMMIT (withTenant), and only then the deletion of every affected user's cache entry
//      (DEL chunks sent concurrently).
//
// A rollback (any throw: mutation, audit, SQL) never reaches step 7, so nothing is deleted for a
// change that did not happen. The deletion is best effort and logged (fixed code, a count) when it
// fails: the stale entries are never served, because PermissionsService serves an entry only when
// its RBAC version equals the one read from PostgreSQL (advanced by this transaction's statements).
//
// Affected users of a target (read under RLS, tenant of the transaction only):
//   role   every user holding the role at any branch or chain-wide;
//   user   that user, with or without assignments (status changes);
//   branch every user assigned at the branch, and every user with a chain-wide assignment (a
//          chain-wide `branch` grant covers all active branches, so creating or archiving one
//          changes their permissions).
import { type AppLogger, LOG } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { type Tx, withTenant } from '../../platform/db/index.js';
import type { AuditAction, AuditEntryOf } from '../audit/audit-entry.js';
import type { AuditWriter } from '../audit/audit-writer.js';
import type { PermissionCache } from './permission-cache.js';
import type { TenantTransaction } from './permissions.service.js';
import { CURRENT_TENANT, lockRbacRevision } from './revision-lock.js';

/** What a change touches; the affected users are derived from these (see the header). */
export interface PermissionChangeTargets {
  readonly roleIds?: readonly string[];
  readonly userIds?: readonly string[];
  readonly branchIds?: readonly string[];
}

/** Per change kind: the audit actions that record it and the target list its object id is in. */
const KIND_RULES = {
  role: { actions: ['role.created', 'role.updated', 'role.deleted'], target: 'roleIds' },
  assignment: { actions: ['user_role.assigned', 'user_role.revoked'], target: 'userIds' },
  user_status: { actions: ['user.disabled', 'user.enabled'], target: 'userIds' },
  // Consuming an activation or password-reset link (S1-10): the user's sessions and permissions
  // are invalidated by SETTING a password; the only entry is user.password_set (not user.enabled)
  // and every target must have one.
  user_password_set: { actions: ['user.password_set'], target: 'userIds' },
  branch_status: { actions: ['branch.created', 'branch.archived'], target: 'branchIds' },
} as const satisfies Record<
  string,
  { actions: readonly AuditAction[]; target: keyof PermissionChangeTargets }
>;
export type PermissionChangeKind = keyof typeof KIND_RULES;
/** An audit entry allowed for change kind K. */
export type PermissionChangeAudit<K extends PermissionChangeKind = PermissionChangeKind> =
  AuditEntryOf<(typeof KIND_RULES)[K]['actions'][number]>;

/** The tenant's subscription quotas and usage, locked FOR UPDATE until COMMIT (null: no row). */
export interface LockedQuota {
  readonly branchQuota: number;
  readonly userQuota: number;
  readonly usedBranches: number;
  readonly usedUsers: number;
}

/** What change.mutate returns: its result, at least one audit entry, and targets it created. */
export interface PermissionChangeOutcome<K extends PermissionChangeKind, T> {
  readonly result: T;
  readonly audit: readonly PermissionChangeAudit<K>[];
  readonly targets?: PermissionChangeTargets;
}

interface PermissionChangeBase<K extends PermissionChangeKind> {
  readonly kind: K;
  readonly targets: PermissionChangeTargets;
}

/**
 * A change and its mutation (run after the revision lock). With `lockQuota: true` the tenant's
 * subscriptions row is locked first and mutate receives it (null: the tenant has no row); without
 * it mutate takes no quota, so a mutate written for a quota but missing the flag does not compile.
 */
export type PermissionChange<K extends PermissionChangeKind, T> = PermissionChangeBase<K> &
  (
    | {
        readonly lockQuota?: false;
        readonly mutate: (tx: Tx) => Promise<PermissionChangeOutcome<K, T>>;
      }
    | {
        readonly lockQuota: true;
        readonly mutate: (
          tx: Tx,
          quota: LockedQuota | null,
        ) => Promise<PermissionChangeOutcome<K, T>>;
      }
  );

export type PermissionChangeErrorCode =
  | 'PERMISSION_CHANGE_TARGET_INVALID'
  | 'PERMISSION_CHANGE_TOO_MANY_TARGETS'
  | 'PERMISSION_CHANGE_NO_TARGET'
  | 'PERMISSION_CHANGE_UNAUDITED';

/** A programming error of the caller: stable code, fixed message, no ids. */
export class PermissionChangeError extends Error {
  override readonly name = 'PermissionChangeError';
  constructor(readonly code: PermissionChangeErrorCode) {
    super(`invalid permission change: ${code}`);
  }
}

/** Ids per target list in one change: bounds the uuid[] parameter, the transaction's lock time
 * and the audit volume. Larger bulk operations split into several changes (several transactions). */
export const PERMISSION_CHANGE_MAX_TARGETS = 5_000;
/** Cache keys per DEL command: keeps each command well under the cache's command timeout. */
export const INVALIDATE_CHUNK = 500;

const idList = z.array(z.uuid().transform((id) => id.toLowerCase())).default([]);
const targetsSchema = z.strictObject({ roleIds: idList, userIds: idList, branchIds: idList });
type Targets = z.output<typeof targetsSchema>;

const lists = (t: Targets) => [t.roleIds, t.userIds, t.branchIds];

function parseTargets(targets: PermissionChangeTargets = {}): Targets {
  const { roleIds = [], userIds = [], branchIds = [] } = targets;
  const tooLong = (list: unknown) =>
    Array.isArray(list) && list.length > PERMISSION_CHANGE_MAX_TARGETS;
  if ([roleIds, userIds, branchIds].some(tooLong)) {
    throw new PermissionChangeError('PERMISSION_CHANGE_TOO_MANY_TARGETS'); // before parsing them
  }
  const parsed = targetsSchema.safeParse(targets);
  if (!parsed.success) throw new PermissionChangeError('PERMISSION_CHANGE_TARGET_INVALID');
  return parsed.data;
}

function requireTarget(t: Targets): Targets {
  if (lists(t).every((list) => list.length === 0)) {
    throw new PermissionChangeError('PERMISSION_CHANGE_NO_TARGET');
  }
  return t;
}

/** The distinct union of a and b, held to the same cap per list. */
function merge(a: Targets, b: Targets): Targets {
  const union = (x: string[], y: string[]) => [...new Set([...x, ...y])];
  const t = {
    roleIds: union(a.roleIds, b.roleIds),
    userIds: union(a.userIds, b.userIds),
    branchIds: union(a.branchIds, b.branchIds),
  };
  if (lists(t).some((list) => list.length > PERMISSION_CHANGE_MAX_TARGETS)) {
    throw new PermissionChangeError('PERMISSION_CHANGE_TOO_MANY_TARGETS');
  }
  return t;
}

/** A Postgres uuid[] literal of validated, lowercased, distinct ids (bound as one parameter). */
const uuidArray = (ids: readonly string[]) => sql`${`{${[...new Set(ids)].join(',')}}`}::uuid[]`;

async function queryAffected(tx: Tx, t: Targets): Promise<string[]> {
  const { rows } = await tx.execute<{ user_id: string }>(sql`
    SELECT ubr.user_id FROM user_branch_roles ubr
     WHERE ubr.tenant_id = ${CURRENT_TENANT}
       AND (ubr.role_id = ANY(${uuidArray(t.roleIds)})
            OR ubr.branch_id = ANY(${uuidArray(t.branchIds)})
            OR (ubr.branch_id IS NULL AND cardinality(${uuidArray(t.branchIds)}) > 0))
    UNION
    SELECT u.id FROM users u
     WHERE u.tenant_id = ${CURRENT_TENANT} AND u.id = ANY(${uuidArray(t.userIds)})
    ORDER BY 1`);
  return rows.map((row) => row.user_id);
}

/**
 * The users whose effective permissions `targets` can change, read in the caller's withTenant
 * transaction `tx` (RLS; without a tenant context the statement fails). Sorted, distinct.
 */
export async function affectedUsers(tx: Tx, targets: PermissionChangeTargets): Promise<string[]> {
  return queryAffected(tx, requireTarget(parseTargets(targets)));
}

/** Every entry is an action of `kind` about one of its targets (the kind's list), and every target
 * of that list has at least one entry: a partially audited change is refused. */
function checkAudit(
  kind: PermissionChangeKind,
  audit: readonly { action: string; objectId?: unknown }[],
  t: Targets,
) {
  const rule = KIND_RULES[kind];
  const allowed = new Set<string>(rule.actions);
  const ids = new Set(t[rule.target]);
  const matches = (entry: (typeof audit)[number]) =>
    allowed.has(entry.action) &&
    typeof entry.objectId === 'string' &&
    ids.has(entry.objectId.toLowerCase());
  const audited = new Set(audit.map((entry) => String(entry.objectId).toLowerCase()));
  const covered = [...ids].every((id) => audited.has(id));
  if (audit.length === 0 || !audit.every(matches) || !covered) {
    throw new PermissionChangeError('PERMISSION_CHANGE_UNAUDITED');
  }
}

export class PermissionChanges {
  /** `logger` receives every failed post-commit deletion (fixed code and a count only). */
  constructor(
    private readonly cache: PermissionCache,
    private readonly audit: Pick<AuditWriter, 'record'>,
    private readonly logger: Pick<AppLogger, 'warn'>,
    private readonly db: TenantTransaction = withTenant,
  ) {}

  /**
   * Runs `change` in one transaction of `tenantId` (steps 1-6 of the header), commits, then deletes
   * the affected users' cache entries and returns the mutation's result. Any throw rolls everything
   * back (mutation and audit) and propagates; nothing is invalidated then. A failed deletion does
   * not fail the call (stale entries are never served); it is logged.
   */
  async apply<K extends PermissionChangeKind, T>(
    tenantId: string,
    change: PermissionChange<K, T>,
  ): Promise<T> {
    // Malformed or oversized targets fail before any database access. Empty ones are allowed
    // here only because mutate may create the target (a new branch); checked after it.
    const targets = parseTargets(change.targets);
    const { result, affected } = await this.db(tenantId, async (tx) => {
      const quota = change.lockQuota ? await lockQuota(tx) : null;
      await lockRbacRevision(tx);
      const before = await queryAffected(tx, targets);
      const outcome = change.lockQuota ? await change.mutate(tx, quota) : await change.mutate(tx);
      const all = requireTarget(merge(targets, parseTargets(outcome.targets)));
      checkAudit(change.kind, outcome.audit, all);
      for (const entry of outcome.audit as readonly PermissionChangeAudit[]) {
        await this.audit.record(tx, entry);
      }
      const after = await queryAffected(tx, all);
      return { result: outcome.result, affected: [...new Set([...before, ...after])] };
    });
    await this.invalidate(tenantId, affected); // after COMMIT
    return result;
  }

  /** Deletes in concurrent chunks; never throws. Logs once per change when any chunk failed. */
  private async invalidate(tenantId: string, userIds: readonly string[]): Promise<void> {
    const chunks: string[][] = [];
    for (let i = 0; i < userIds.length; i += INVALIDATE_CHUNK) {
      chunks.push(userIds.slice(i, i + INVALIDATE_CHUNK));
    }
    const done = await Promise.all(chunks.map((chunk) => this.cache.invalidate(tenantId, chunk)));
    const failed = chunks.reduce((sum, chunk, i) => sum + (done[i] ? 0 : chunk.length), 0);
    if (failed > 0) {
      this.logger.warn(LOG.permissionCacheDegraded, {
        code: 'PERMISSION_CACHE_INVALIDATION_FAILED',
        count: failed,
      });
    }
  }
}

/** The quota lock: the tenant's subscriptions row FOR UPDATE (spa_app may update its counters). */
async function lockQuota(tx: Tx): Promise<LockedQuota | null> {
  const { rows } = await tx.execute<Record<keyof LockedQuota, number>>(sql`
    SELECT branch_quota AS "branchQuota", user_quota AS "userQuota",
           used_branches AS "usedBranches", used_users AS "usedUsers"
      FROM subscriptions WHERE tenant_id = ${CURRENT_TENANT} FOR UPDATE`);
  return rows[0] ?? null;
}
