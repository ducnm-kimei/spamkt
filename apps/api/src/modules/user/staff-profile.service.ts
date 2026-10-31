// Staff profile edit (S1-13g; US-TEN-01; CLAUDE.md invariants 2, 3, 7, 8). PATCH /api/users/:id.
// ONE tenant transaction: lockRbacRevision first (erd.md lock order), then the actor's permissions
// and the COMPLETE-account authorization are read again (partial coverage 404 before the stronger
// target 403: authorizeAccountAccess), then the target row is locked and the MERGED identifiers
// are validated (at least one must remain). No-op edits write nothing. Audit, same transaction:
// user.updated {fields:['full_name']} for the name and user.identifier_changed {fields:[...]} for
// phone/email, field names only, never values. A concurrent identical identifier is the partial
// unique index's 409 USER_IDENTIFIER_TAKEN. Status, roles and sessions are other endpoints; no
// blanket self-edit prohibition (anti-escalation applies as for any target).
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  STAFF_ERROR_CODES,
  type Staff,
  type StaffUpdateRequest,
} from '@spamkt/shared';
import { count, eq, sql } from 'drizzle-orm';
import { userBranchRoles, users } from '../../db/schema/index.js';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { lockRbacRevision } from '../rbac/revision-lock.js';
import { retireUserCredentialTokens } from '../auth/credential-token.repository.js';
import { retireUserOtpChallenges } from '../auth/otp.repository.js';
import { revokeSessionsWithEffects } from '../auth/session-revocation.js';
import { authorize } from '../auth/user-status.service.js';
import { isIdentifierTaken } from './staff-create.repository.js';
import { findStaff } from './staff-read.repository.js';

export interface StaffProfileResult {
  readonly userId: string;
  readonly changed: boolean;
  /** The target has at least one assignment (all of them are hidden in a degraded response). */
  readonly hasAssignments: boolean;
  /** The row as stored after the edit; enough for a degraded response if the read-back fails. */
  readonly row: Pick<
    Staff,
    'fullName' | 'phone' | 'email' | 'status' | 'lastLoginAt' | 'createdAt'
  >;
}

@Injectable()
export class StaffProfileService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  /** Tenant-wide read of the edited user: the edit was authorized (complete account). */
  readUpdated(tenantId: string, userId: string): Promise<Staff | undefined> {
    return withTenant(tenantId, (tx) =>
      findStaff(
        tx,
        { userId, scope: { all: true, branchIds: [], assigned: false, own: false } },
        userId,
      ),
    );
  }

  async update(
    actor: { tenantId: string; userId: string; sessionId: string },
    targetUserId: string,
    input: StaffUpdateRequest, // already validated (and normalized) by the controller
    context?: AuditContext,
  ): Promise<StaffProfileResult> {
    const ctx = context === undefined ? {} : { context };
    try {
      return await withTenant(actor.tenantId, async (tx) => {
        await lockRbacRevision(tx);
        const target = await authorize(tx, actor.userId, targetUserId);
        const [row] = await tx
          .select()
          .from(users)
          .where(eq(users.id, target.userId))
          .for('no key update');
        if (row === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
        const next = {
          fullName: input.fullName ?? row.fullName,
          phoneE164: input.phone === undefined ? row.phoneE164 : input.phone,
          email: input.email === undefined ? row.email : input.email,
        };
        if (next.phoneE164 === null && next.email === null) {
          throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
        }
        const nameChanged = next.fullName !== row.fullName;
        const identifiers = [
          ...(next.phoneE164 !== row.phoneE164 ? (['phone'] as const) : []),
          ...(next.email !== row.email ? (['email'] as const) : []),
        ];
        const [assigned] = await tx
          .select({ n: count() })
          .from(userBranchRoles)
          .where(eq(userBranchRoles.userId, target.userId));
        const result = (changed: boolean): StaffProfileResult => ({
          userId: target.userId,
          changed,
          hasAssignments: (assigned?.n ?? 0) > 0,
          row: {
            fullName: next.fullName,
            phone: next.phoneE164,
            email: next.email,
            status: row.status,
            lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
            createdAt: row.createdAt.toISOString(),
          },
        });
        if (!nameChanged && identifiers.length === 0) return result(false);
        await tx
          .update(users)
          .set({ ...next, updatedAt: sql`now()` })
          .where(eq(users.id, target.userId));
        const base = { actor: { kind: 'user' as const, id: actor.userId }, ...ctx };
        if (nameChanged) {
          await this.audit.record(tx, {
            ...base,
            action: 'user.updated',
            objectId: target.userId,
            after: { fields: ['full_name'] },
          });
        }
        if (identifiers.length > 0) {
          await this.audit.record(tx, {
            ...base,
            action: 'user.identifier_changed',
            objectId: target.userId,
            after: { fields: identifiers },
          });
        }
        if (identifiers.length > 0) {
          // The login identifier changed (only when a value really changed): links and OTP steps
          // minted for the old one die, and the target's sessions are revoked, all in this
          // transaction (lock order: users -> credentials -> sessions -> refresh tokens). Editing
          // yourself keeps the current session; your other sessions are revoked.
          await retireUserCredentialTokens(tx, actor.tenantId, target.userId);
          await retireUserOtpChallenges(tx, actor.tenantId, target.userId);
          const self = target.userId === actor.userId;
          await revokeSessionsWithEffects(tx, this.audit, {
            ...(self
              ? { mode: 'all-except-current' as const, currentSessionId: actor.sessionId }
              : { mode: 'all' as const }),
            userId: target.userId,
            reason: self ? 'self' : 'manager',
            actor: base.actor,
            ...ctx,
          });
        }
        return result(true);
      });
    } catch (error) {
      if (isIdentifierTaken(error)) {
        // Accepted tradeoff (same as create): an editor in scope can observe that an identifier
        // exists; unavoidable for unique identifiers.
        throw new AppException(409, STAFF_ERROR_CODES.USER_IDENTIFIER_TAKEN);
      }
      throw error;
    }
  }
}
