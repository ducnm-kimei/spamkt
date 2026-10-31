// Staff creation (S1-13e; US-TEN-01; CLAUDE.md invariants 1-3, 7, 8). Exposed by POST /api/users (S1-13f).
// ONE transaction through PermissionChanges (kind assignment, lockQuota): the subscription row
// FOR UPDATE first, then the RBAC revision lock (erd.md "Thứ tự khóa"), and only then, in mutate:
//   1. the actor's permissions are read AGAIN (fresh, after the locks) and every proposed
//      assignment is authorized in creation mode (user.manage scope, canAssign, owner only
//      chain-wide by an owner, no grant beyond the actor's): 403 / 404 before anything is written;
//   2. the plan quota is checked against the LIVE active-plus-invited count (never the stored
//      counter): 409 SUBSCRIPTION_MISSING / USER_QUOTA_EXCEEDED. Authorization first, so a caller
//      without the right learns nothing about the plan;
//   3. the invited user (no credential) and its assignments are inserted, used_users is synced to
//      the live count, user.created is recorded, and the activation link is issued with
//      issueCredentialLink in this same transaction (it does not authorize: step 1 did);
//   4. PermissionChanges records user_role.assigned for the new user and, after COMMIT, drops the
//      permission cache entry.
// Any failure (audit, token, quota, identifier) rolls every effect back. The raw token is part of
// the return value, so it exists outside the transaction only after COMMIT; it is never audited.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  STAFF_ERROR_CODES,
  staffCreateRequestSchema,
  type Staff,
  type StaffCreateRequest,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { issueCredentialLink, type IssuedCredentialLink } from '../auth/credential-link.service.js';
import { PermissionChanges } from '../rbac/permission-change.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { findStaff } from './staff-read.repository.js';
import { applyAssignmentDiff, authorizeAssignments } from './staff-assignment.repository.js';
import {
  countQuotaUsers,
  insertInvitedUser,
  isIdentifierTaken,
  syncUsedUsers,
} from './staff-create.repository.js';

export interface StaffCreated {
  readonly userId: string;
  readonly createdAt: Date;
  /** Raw token: show once, never store or log. Valid only because the transaction committed. */
  readonly activation: IssuedCredentialLink;
}

@Injectable()
export class StaffCreateService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(PermissionChanges) private readonly changes: PermissionChanges,
  ) {}

  /** The just-created user, tenant-wide: creation was authorized, so the request-time (possibly
   * stale) scope is not consulted. Callers must tolerate a failure (the link is already out). */
  async readCreated(tenantId: string, userId: string): Promise<Staff | undefined> {
    return withTenant(tenantId, (tx) =>
      findStaff(
        tx,
        { userId, scope: { all: true, branchIds: [], assigned: false, own: false } },
        userId,
      ),
    );
  }

  async create(
    actor: { tenantId: string; userId: string },
    rawInput: StaffCreateRequest,
    context?: AuditContext,
  ): Promise<StaffCreated> {
    // Never trust the caller's normalization: re-validate (and re-normalize) before any lock/DB work.
    const parsed = staffCreateRequestSchema.safeParse(rawInput);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const input = parsed.data;
    const userId = uuidv7();
    const ctx = context === undefined ? {} : { context };
    try {
      return await this.changes.apply(actor.tenantId, {
        kind: 'assignment',
        targets: {},
        lockQuota: true,
        mutate: async (tx, quota) => {
          const loaded = await loadEffectivePermissions(tx, actor.userId);
          if (loaded === undefined) throw new AppException(403, 'PERMISSION_DENIED');
          const { diff } = await authorizeAssignments(
            tx,
            loaded.effective,
            undefined,
            input.assignments,
          );
          if (quota === null) throw new AppException(409, STAFF_ERROR_CODES.SUBSCRIPTION_MISSING);
          if ((await countQuotaUsers(tx)) >= quota.userQuota) {
            throw new AppException(
              409,
              STAFF_ERROR_CODES.USER_QUOTA_EXCEEDED,
              'The plan user limit is reached; contact the provider to raise it.',
            );
          }
          await insertInvitedUser(tx, {
            id: userId,
            tenantId: actor.tenantId,
            fullName: input.fullName,
            ...(input.phone === undefined ? {} : { phoneE164: input.phone }),
            ...(input.email === undefined ? {} : { email: input.email }),
          });
          const applied = await applyAssignmentDiff(tx, actor.tenantId, userId, diff, actor.userId);
          await syncUsedUsers(tx);
          await this.audit.record(tx, {
            action: 'user.created',
            actor: { kind: 'user', id: actor.userId },
            objectId: userId,
            after: { status: 'invited', assignmentCount: applied.added.length },
            ...ctx,
          });
          const activation = await issueCredentialLink(tx, this.audit, {
            tenantId: actor.tenantId,
            actorUserId: actor.userId,
            userId,
            purpose: 'activation',
            ...ctx,
          });
          return {
            result: { userId, createdAt: new Date(), activation },
            targets: { userIds: [userId] },
            audit: applied.added.map((a) => ({
              action: 'user_role.assigned' as const,
              actor: { kind: 'user' as const, id: actor.userId },
              objectId: userId,
              after: { roleId: a.roleId, branchId: a.branchId },
              ...ctx,
            })),
          };
        },
      });
    } catch (error) {
      if (isIdentifierTaken(error)) {
        // Accepted tradeoff: a creator with user.manage in scope learns that this phone/email is
        // already used by some non-disabled account of the tenant. Unavoidable for a unique
        // identifier, and not a scope leak of profile data (nothing about the owner is revealed).
        throw new AppException(409, STAFF_ERROR_CODES.USER_IDENTIFIER_TAKEN);
      }
      throw error;
    }
  }
}
