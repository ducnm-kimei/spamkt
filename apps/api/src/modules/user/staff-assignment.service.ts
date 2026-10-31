// Staff role replacement (S1-13h; US-TEN-13; permissions.md §4.3; CLAUDE.md invariants 2, 3, 8).
// PUT /api/users/:id/branch-roles. ONE transaction through PermissionChanges (kind assignment, no
// quota lock: assignments change neither status nor usage): lockRbacRevision first, then in mutate
// the actor is read again, authorizeAssignments judges scope before authority and replaces ONLY the
// actor's writable set (everything hidden, chain-wide-not-writable or archived is preserved), the
// diff is applied and user_role.assigned / user_role.revoked are returned per applied change.
// LAST_OWNER: after the diff, removing an owner assignment must leave an ACTIVE chain-wide owner
// (409); the check runs under the revision lock, held to COMMIT, so two concurrent removals or a
// removal racing a disable serialize. An identical replacement writes and audits nothing: mutate
// leaves through a private signal (the transaction rolls back an empty effect set) and the result
// is returned as success.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { STAFF_ERROR_CODES, type Staff, type StaffAssignment, staffSchema } from '@spamkt/shared';
import { count, eq } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { userBranchRoles, users } from '../../db/schema/index.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { PermissionChanges } from '../rbac/permission-change.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { applyAssignmentDiff, authorizeAssignments } from './staff-assignment.repository.js';
import { findStaff } from './staff-read.repository.js';

export interface StaffAssignmentsDone {
  readonly userId: string;
  readonly changed: boolean;
  readonly hasAssignments: boolean;
  readonly row: Pick<
    Staff,
    'fullName' | 'phone' | 'email' | 'status' | 'lastLoginAt' | 'createdAt'
  >;
}

/** Leaves mutate without effects when the replacement changes nothing. */
class NoChange extends Error {
  constructor(readonly done: StaffAssignmentsDone) {
    super('no change');
  }
}

/** Distinct ACTIVE users holding the system owner role chain-wide, as of this transaction. */
async function activeOwners(tx: Tx): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`
    SELECT count(DISTINCT u.id)::int AS n
      FROM user_branch_roles ubr
      JOIN roles r ON r.tenant_id = ubr.tenant_id AND r.id = ubr.role_id
      JOIN users u ON u.tenant_id = ubr.tenant_id AND u.id = ubr.user_id
     WHERE r.system_key = 'owner' AND ubr.branch_id IS NULL AND u.status = 'active'`);
  return Number(rows[0]?.n ?? 0);
}

@Injectable()
export class StaffAssignmentService {
  private readonly log = new Logger(StaffAssignmentService.name);

  constructor(@Inject(PermissionChanges) private readonly changes: PermissionChanges) {}

  async replace(
    actor: { tenantId: string; userId: string },
    targetUserId: string,
    assignments: readonly StaffAssignment[], // already validated by the controller
    context?: AuditContext,
  ): Promise<StaffAssignmentsDone> {
    const ctx = context === undefined ? {} : { context };
    const who = { kind: 'user' as const, id: actor.userId };
    try {
      return await this.changes.apply(actor.tenantId, {
        kind: 'assignment',
        targets: { userIds: [targetUserId] },
        mutate: async (tx) => {
          const loaded = await loadEffectivePermissions(tx, actor.userId);
          if (loaded === undefined) throw new AppException(403, 'PERMISSION_DENIED');
          const { target, diff } = await authorizeAssignments(
            tx,
            loaded.effective,
            targetUserId,
            assignments,
          );
          if (target === undefined) throw scopedNotFound();
          const [row] = await tx.select().from(users).where(eq(users.id, target.userId));
          if (row === undefined) throw scopedNotFound();
          const done = async (changed: boolean): Promise<StaffAssignmentsDone> => {
            const [n] = await tx
              .select({ n: count() })
              .from(userBranchRoles)
              .where(eq(userBranchRoles.userId, target.userId));
            return {
              userId: target.userId,
              changed,
              hasAssignments: (n?.n ?? 0) > 0,
              row: {
                fullName: row.fullName,
                phone: row.phoneE164,
                email: row.email,
                status: row.status,
                lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
                createdAt: row.createdAt.toISOString(),
              },
            };
          };
          if (diff.add.length === 0 && diff.remove.length === 0) {
            throw new NoChange(await done(false));
          }
          const applied = await applyAssignmentDiff(
            tx,
            actor.tenantId,
            target.userId,
            diff,
            actor.userId,
          );
          if (
            diff.remove.some((a) => a.role.systemKey === 'owner') &&
            (await activeOwners(tx)) === 0
          ) {
            throw new AppException(409, STAFF_ERROR_CODES.LAST_OWNER);
          }
          const entry =
            (action: 'user_role.assigned' | 'user_role.revoked') =>
            (a: { branchId: string | null; roleId: string }) => ({
              action,
              actor: who,
              objectId: target.userId,
              after: { roleId: a.roleId, branchId: a.branchId },
              ...ctx,
            });
          return {
            result: await done(true),
            audit: [
              ...applied.removed.map(entry('user_role.revoked')),
              ...applied.added.map(entry('user_role.assigned')),
            ],
          };
        },
      });
    } catch (error) {
      if (error instanceof NoChange) return error.done;
      throw error;
    }
  }

  /**
   * The updated user as the response: a tenant-wide read (the replacement was authorized), and
   * nothing fallible after the commit: a failed read degrades to the stored row with every
   * membership reported as hidden.
   */
  async respond(tenantId: string, done: StaffAssignmentsDone): Promise<Staff> {
    const user = await withTenant(tenantId, (tx) =>
      findStaff(
        tx,
        { userId: done.userId, scope: { all: true, branchIds: [], assigned: false, own: false } },
        done.userId,
      ),
    ).catch((error) => {
      this.log.warn(
        `updated user read-back failed (${error instanceof Error ? error.name : 'unknown'})`,
      );
      return undefined;
    });
    const full = staffSchema.safeParse(user);
    if (full.success) return full.data;
    return {
      id: done.userId,
      ...done.row,
      memberships: [],
      hasHiddenMemberships: done.hasAssignments,
    };
  }
}
