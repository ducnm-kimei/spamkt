// One-time credential-link issuance (S1-10c; US-TEN-01, US-TEN-06; CLAUDE.md invariants 2, 3, 7, 8).
// A manager issues an activation link (invited account) or a password-reset link (active account;
// a disabled one is enabled through the explicit flow first). issue() runs in one withTenant
// transaction: lockRbacRevision first, then the actor's permissions and the complete-account
// authorization are read again (same helpers as UserStatusService: 403 without user.manage, 404
// outside the scope or tenant, 403 ROLE_ESCALATION for a stronger target), then issueCredentialLink
// locks the target user, retires the earlier link of that purpose, inserts the new digest and
// writes the audit entry in the SAME transaction. The raw token leaves only after COMMIT, as the
// return value: it is never persisted (SHA-256 only), audited or logged. The service returns the
// token; the controller (S1-10e) builds the URL.
// issueCredentialLink(tx, ...) is the transaction-level helper for a caller that already holds the
// tenant transaction and has authorized the actor itself (staff creation, S1-13).
import { Injectable } from '@nestjs/common';
import { CREDENTIAL_TOKEN_ERROR_CODES, type CredentialTokenPurpose, scopeOf } from '@spamkt/shared';
import { z } from 'zod';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { lockRbacRevision } from '../rbac/revision-lock.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { authorizeAccountAccess } from './account-access.repository.js';
import { newCredentialToken, replaceCredentialToken } from './credential-token.repository.js';

export interface IssuedCredentialLink {
  /** The raw bearer token: shown once to the manager, never stored or logged. */
  readonly token: string;
  readonly expiresAt: Date;
}
export interface CredentialLinkActor {
  readonly tenantId: string;
  readonly userId: string;
}

const AUDIT_ACTION = {
  activation: 'user.activation_link_created',
  password_reset: 'user.password_reset_link_created',
} as const satisfies Record<CredentialTokenPurpose, string>;

/**
 * Issues the link inside the caller's tenant transaction (the caller commits, then hands the token
 * out; a rollback discards both the link and its audit entry). Locks the target user, so concurrent
 * issuances and a concurrent consumption serialize. 404 when the user is not in the tenant, 409
 * CREDENTIAL_LINK_STATE_CONFLICT when the status does not fit the purpose (nothing is written).
 */
export async function issueCredentialLink(
  tx: Tx,
  audit: Pick<AuditWriter, 'record'>,
  input: {
    readonly tenantId: string;
    readonly actorUserId: string;
    readonly userId: string;
    readonly purpose: CredentialTokenPurpose;
    readonly context?: AuditContext;
  },
): Promise<IssuedCredentialLink> {
  const { token, digest } = newCredentialToken();
  const replaced = await replaceCredentialToken(tx, {
    tenantId: input.tenantId,
    userId: input.userId,
    purpose: input.purpose,
    digest,
    createdBy: input.actorUserId,
  });
  if (replaced === undefined) throw scopedNotFound();
  if (replaced.outcome !== 'issued') {
    throw new AppException(409, CREDENTIAL_TOKEN_ERROR_CODES.CREDENTIAL_LINK_STATE_CONFLICT);
  }
  await audit.record(tx, {
    action: AUDIT_ACTION[input.purpose],
    actor: { kind: 'user', id: input.actorUserId },
    objectId: input.userId,
    ...(input.context === undefined ? {} : { context: input.context }),
  });
  return { token, expiresAt: replaced.expiresAt };
}

@Injectable()
export class CredentialLinkService {
  constructor(private readonly audit: AuditWriter) {}

  activation(
    actor: CredentialLinkActor,
    targetUserId: string,
    context?: AuditContext,
  ): Promise<IssuedCredentialLink> {
    return this.issue(actor, targetUserId, 'activation', context);
  }

  passwordReset(
    actor: CredentialLinkActor,
    targetUserId: string,
    context?: AuditContext,
  ): Promise<IssuedCredentialLink> {
    return this.issue(actor, targetUserId, 'password_reset', context);
  }

  private async issue(
    actor: CredentialLinkActor,
    targetUserId: string,
    purpose: CredentialTokenPurpose,
    context?: AuditContext,
  ): Promise<IssuedCredentialLink> {
    if (!z.uuid().safeParse(targetUserId).success) throw scopedNotFound();
    // withTenant resolves after COMMIT: the token is handed out only once the link is durable.
    return withTenant(actor.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined) throw new AppException(403, 'PERMISSION_DENIED');
      const { effective } = loaded;
      const target = await authorizeAccountAccess(
        tx,
        { userId: actor.userId, scope: scopeOf(effective, 'user.manage') },
        effective,
        targetUserId,
      );
      return issueCredentialLink(tx, this.audit, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        userId: target.userId,
        purpose,
        ...(context === undefined ? {} : { context }),
      });
    });
  }
}
