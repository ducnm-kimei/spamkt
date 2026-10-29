// Employee status and login unlock (S1-09c; US-TEN-06, 07; CLAUDE.md invariants 2, 3, 8).
// Disable / enable run through PermissionChanges.apply (kind user_status), which owns the
// transaction and takes lockRbacRevision(tx) first. Inside it, in this order: the actor's
// permissions and the target's complete-account authorization are read again (not the guard's
// cached object); the target users row is locked; the status changes; a disabled owner leaves at
// least one other ACTIVE chain-wide owner or the whole change rolls back (409 LAST_OWNER).
// Disabling revokes every target session in the same transaction; enabling never restores them
// (the user logs in again). Only active <-> disabled: an invited target (activation is S1-10) or a
// repeat of the current status is 409 with no audit entry. Enabling can collide with another
// non-disabled user holding the same phone/email (partial unique index): stable 409.
// Unlock is separate: same authorization (revision lock first), lock order users -> credentials,
// resets the counters and audits auth.lockout_cleared only when something changed.
import { Injectable } from '@nestjs/common';
import { scopeOf } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { users } from '../../db/schema/index.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { PermissionChanges, type PermissionChangeAudit } from '../rbac/permission-change.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { lockRbacRevision } from '../rbac/revision-lock.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { type AccountTarget, authorizeAccountAccess } from './account-access.repository.js';
import {
  lockCredentialForUnlock,
  RESET_LOCKOUT_STATE,
  saveLockoutState,
} from './credentials.repository.js';
import { revokeSessionsWithEffects } from './session-revocation.js';

export interface StatusActor {
  readonly tenantId: string;
  readonly userId: string;
}
export interface StatusResult {
  readonly userId: string;
  readonly status: 'active' | 'disabled';
  /** Sessions revoked by this call (disable only). */
  readonly revokedSessionIds: readonly string[];
}
export interface UnlockResult {
  readonly userId: string;
  /** False when the account had nothing to clear (no audit written). */
  readonly changed: boolean;
}

const UNIQUE_VIOLATION = '23505';
const isUniqueViolation = (error: unknown): boolean => {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | undefined;
  return e?.code === UNIQUE_VIOLATION || e?.cause?.code === UNIQUE_VIOLATION;
};

@Injectable()
export class UserStatusService {
  constructor(
    private readonly changes: PermissionChanges,
    private readonly audit: AuditWriter,
  ) {}

  disable(actor: StatusActor, targetUserId: string, context?: AuditContext): Promise<StatusResult> {
    return this.change(actor, targetUserId, 'disabled', context);
  }

  enable(actor: StatusActor, targetUserId: string, context?: AuditContext): Promise<StatusResult> {
    return this.change(actor, targetUserId, 'active', context);
  }

  private change(
    actor: StatusActor,
    targetUserId: string,
    to: 'active' | 'disabled',
    context?: AuditContext,
  ): Promise<StatusResult> {
    if (!z.uuid().safeParse(targetUserId).success) return Promise.reject(scopedNotFound());
    const userIds = [targetUserId];
    return this.changes.apply(actor.tenantId, {
      kind: 'user_status',
      targets: { userIds },
      lockQuota: true,
      mutate: async (tx, quota) => {
        const target = await authorize(tx, actor.userId, targetUserId);
        // The row as locked: authorizeAccountAccess read it before the lock.
        const [row] = await tx
          .select({ status: users.status })
          .from(users)
          .where(eq(users.id, target.userId))
          .for('no key update');
        if (row === undefined) throw scopedNotFound();
        const from = row.status;
        if (from === 'invited') throw new AppException(409, 'USER_NOT_ACTIVATED');
        if (from !== (to === 'disabled' ? 'active' : 'disabled')) {
          throw new AppException(409, 'STATUS_UNCHANGED');
        }
        // used_users counts non-disabled users (invited included, from creation): quota is held
        // FOR UPDATE since PermissionChanges' first step, so concurrent enables cannot overshoot.
        if (to === 'active' && quota !== null && quota.usedUsers >= quota.userQuota) {
          throw new AppException(409, 'USER_QUOTA_EXCEEDED');
        }
        if (quota !== null) await bumpUsedUsers(tx, to === 'active' ? 1 : -1);
        await writeStatus(tx, target.userId, to);
        if (to === 'disabled' && target.isOwner && (await activeOwners(tx)) === 0) {
          throw new AppException(409, 'LAST_OWNER');
        }
        const revoked =
          to === 'disabled'
            ? await revokeSessionsWithEffects(tx, this.audit, {
                mode: 'all',
                userId: target.userId,
                reason: 'user_disabled',
                actor: { kind: 'user', id: actor.userId },
                ...(context === undefined ? {} : { context }),
              })
            : { revokedIds: [] };
        const entry: PermissionChangeAudit<'user_status'> = {
          action: to === 'disabled' ? 'user.disabled' : 'user.enabled',
          actor: { kind: 'user', id: actor.userId },
          objectId: target.userId,
          ...(context === undefined ? {} : { context }),
        };
        return {
          result: { userId: target.userId, status: to, revokedSessionIds: revoked.revokedIds },
          audit: [entry],
        };
      },
    });
  }

  /** Clears the login lock and failure counters; never touches status or sessions. */
  unlock(actor: StatusActor, targetUserId: string, context?: AuditContext): Promise<UnlockResult> {
    return withTenant(actor.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      const target = await authorize(tx, actor.userId, targetUserId);
      const state = await lockCredentialForUnlock(tx, target.userId);
      const changed =
        state !== undefined &&
        (state.failedCount !== 0 || state.lockedUntil !== null || state.lockoutLevel !== 0);
      if (changed) {
        await saveLockoutState(tx, target.userId, RESET_LOCKOUT_STATE);
        await this.audit.record(tx, {
          action: 'auth.lockout_cleared',
          actor: { kind: 'user', id: actor.userId },
          objectId: target.userId,
          after: { lockoutLevel: state.lockoutLevel },
          ...(context === undefined ? {} : { context }),
        });
      }
      return { userId: target.userId, changed };
    });
  }
}

/** Actor eligibility, permissions and complete-account authorization, read after the revision lock. */
export async function authorize(
  tx: Tx,
  actorId: string,
  targetUserId: string,
): Promise<AccountTarget> {
  const loaded = await loadEffectivePermissions(tx, actorId);
  if (loaded === undefined) throw new AppException(403, 'PERMISSION_DENIED');
  const { effective } = loaded;
  return authorizeAccountAccess(
    tx,
    { userId: actorId, scope: scopeOf(effective, 'user.manage') },
    effective,
    targetUserId,
  );
}

async function writeStatus(tx: Tx, userId: string, to: 'active' | 'disabled'): Promise<void> {
  try {
    await tx
      .update(users)
      .set({
        status: to,
        disabledAt: to === 'disabled' ? sql`now()` : null,
        updatedAt: sql`now()`,
      })
      .where(eq(users.id, userId));
  } catch (error) {
    if (isUniqueViolation(error)) throw new AppException(409, 'IDENTIFIER_IN_USE'); // no SQL leaks
    throw error;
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

/** Explicit SQL: spa_app may UPDATE used_users but not updated_at (Drizzle would write it). */
async function bumpUsedUsers(tx: Tx, delta: 1 | -1): Promise<void> {
  await tx.execute(sql`
    UPDATE subscriptions SET used_users = GREATEST(used_users + ${delta}, 0)
     WHERE tenant_id = current_setting('app.tenant_id')::uuid`);
}
