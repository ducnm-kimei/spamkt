// Session revocation use cases (S1-09b; US-TEN-06, 07; CLAUDE.md invariants 2, 3, 8).
//   Self: only the caller's own principal decides whose sessions are touched (never a parameter);
//     revoking one session may close the current one, "others" keeps it.
//   Administrative: lockRbacRevision first (RBAC mutex, before users/credentials), then the actor's
//     permissions and the target's complete-account authorization are read AGAIN in this very
//     transaction (not from PermissionGuard's cached object), then the ordered revocation. 403
//     PERMISSION_DENIED lacking user.manage, 404 for a target outside the scope or of another
//     tenant, 403 ROLE_ESCALATION for a stronger target.
// Specific-id operations bind the target user id and the session id; a miss is 404 NOT_FOUND.
// A selected session that is not live (expired, already revoked) is 404 like GET: no audit or event.
// Bulk revocation with nothing left to revoke succeeds silently.
import { Injectable } from '@nestjs/common';
import {
  type SessionList,
  type SessionListQuery,
  type SessionSummary,
  scopeOf,
} from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { lockRbacRevision } from '../rbac/revision-lock.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { authorizeAccountAccess } from './account-access.repository.js';
import { getLiveSession, listLiveSessions } from './session-management.repository.js';
import {
  type RevocationRequest,
  type RevocationResult,
  revokeSessionsWithEffects,
} from './session-revocation.js';

export interface SessionActor {
  readonly tenantId: string;
  readonly userId: string;
  readonly sessionId: string;
}
export type SessionOpContext = AuditContext;

/** isCurrent is only meaningful when an administrator looks at their own account. */
const currentOf = (actor: SessionActor, targetUserId: string) =>
  targetUserId === actor.userId ? actor.sessionId : undefined;

@Injectable()
export class SessionManagementService {
  constructor(private readonly audit: AuditWriter) {}

  /** Revokes one of the caller's own sessions (the current one included). */
  revokeOwnSession(
    actor: SessionActor,
    sessionId: string,
    context?: SessionOpContext,
  ): Promise<RevocationResult & { readonly wasCurrent: boolean }> {
    return this.run(actor, { mode: 'selected', sessionId }, 'self', context).then((r) => ({
      ...r,
      wasCurrent: sessionId.toLowerCase() === actor.sessionId,
    }));
  }

  /** Revokes every other session of the caller; the current one stays. */
  revokeOtherSessions(actor: SessionActor, context?: SessionOpContext): Promise<RevocationResult> {
    return this.run(
      actor,
      { mode: 'all-except-current', currentSessionId: actor.sessionId },
      'self',
      context,
    );
  }

  /** Administrative read: the live sessions of `targetUserId` (S1-09f); same authorization, no lock. */
  listUserSessions(
    actor: SessionActor,
    targetUserId: string,
    query: SessionListQuery,
  ): Promise<SessionList> {
    return withTenant(actor.tenantId, async (tx) => {
      const target = await this.authorize(tx, actor.userId, targetUserId);
      return listLiveSessions(tx, target.userId, query, currentOf(actor, target.userId));
    });
  }

  /** Administrative read: one live session of `targetUserId`, bound to that user (else 404). */
  getUserSession(
    actor: SessionActor,
    targetUserId: string,
    sessionId: string,
  ): Promise<SessionSummary> {
    return withTenant(actor.tenantId, async (tx) => {
      const target = await this.authorize(tx, actor.userId, targetUserId);
      const found = await getLiveSession(
        tx,
        target.userId,
        sessionId,
        currentOf(actor, target.userId),
      );
      if (found === undefined) throw scopedNotFound();
      return found;
    });
  }

  /** Administrative: one session of `targetUserId`. */
  revokeUserSession(
    actor: SessionActor,
    targetUserId: string,
    sessionId: string,
    context?: SessionOpContext,
  ): Promise<RevocationResult> {
    return this.admin(actor, targetUserId, { mode: 'selected', sessionId }, context);
  }

  /** Administrative: every session of `targetUserId`. */
  revokeAllUserSessions(
    actor: SessionActor,
    targetUserId: string,
    context?: SessionOpContext,
  ): Promise<RevocationResult> {
    return this.admin(actor, targetUserId, { mode: 'all' }, context);
  }

  private run(
    actor: SessionActor,
    scope:
      | { mode: 'selected'; sessionId: string }
      | { mode: 'all-except-current'; currentSessionId: string },
    reason: 'self',
    context?: SessionOpContext,
  ): Promise<RevocationResult> {
    return withTenant(actor.tenantId, async (tx) => {
      const result = await revokeSessionsWithEffects(tx, this.audit, {
        ...scope,
        userId: actor.userId,
        reason,
        actor: { kind: 'user', id: actor.userId },
        ...(context === undefined ? {} : { context }),
      });
      if (!result.found) throw scopedNotFound();
      return result;
    });
  }

  private admin(
    actor: SessionActor,
    targetUserId: string,
    scope: { mode: 'all' } | { mode: 'selected'; sessionId: string },
    context?: SessionOpContext,
  ): Promise<RevocationResult> {
    return withTenant(actor.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      const target = await this.authorize(tx, actor.userId, targetUserId);
      const request: RevocationRequest = {
        ...scope,
        userId: target.userId,
        reason: 'manager',
        actor: { kind: 'user', id: actor.userId },
        ...(context === undefined ? {} : { context }),
      };
      const result = await revokeSessionsWithEffects(tx, this.audit, request);
      if (!result.found) throw scopedNotFound();
      return result;
    });
  }

  /** Permissions and target authorization, read in the mutation's own transaction. */
  private async authorize(tx: Tx, actorId: string, targetUserId: string) {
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
}
