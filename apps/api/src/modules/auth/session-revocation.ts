// Transactional session revocation (S1-09b; US-TEN-06, 07; CLAUDE.md invariants 7, 8). Runs inside
// the caller's withTenant transaction (spa_app, RLS on) and never opens one. One call revokes
// through the repository, writes auth.session_revoked ONCE per session THIS call revoked
// (AuditWriter: audit row + its own outbox event) and inserts ONE user.sessions_revoked domain
// event (a distinct outbox_events row, versioned, bounded). Revocation, audits and event commit or
// roll back together; a repeated revocation revokes nothing and so writes nothing.
// Lock order: the caller took the RBAC revision (administrative mutations) before this runs; then
// users -> user_sessions (revokeUserSessions) or the session row (selected). No consumer here:
// Socket.IO disconnection and push deletion are later work.
import {
  SESSIONS_REVOKED_EVENT,
  SESSIONS_REVOKED_MAX_IDS,
  SESSIONS_REVOKED_VERSION,
  sessionsRevokedEventSchema,
  type SessionsRevokedEvent,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import type { AuditActor, AuditContext } from '../audit/audit-entry.js';
import { type AuditWriter, toAuditError } from '../audit/audit-writer.js';
import {
  lockUserSession,
  revokeSession,
  revokeUserSessions,
  type SessionRevokeReason,
} from './sessions.repository.js';

export type RevocationRequest = {
  readonly userId: string;
  readonly reason: SessionRevokeReason;
  /** user for self / manager / user_disabled, system for password_changed (audit-entry rules). */
  readonly actor: Extract<AuditActor, { kind: 'user' | 'system' }>;
  readonly context?: AuditContext;
} & (
  | { readonly mode: 'all' }
  | { readonly mode: 'all-except-current'; readonly currentSessionId: string }
  | { readonly mode: 'selected'; readonly sessionId: string }
);

export interface RevocationResult {
  /** False only for 'selected' when no session of that user has this id (the caller answers 404). */
  readonly found: boolean;
  /** The sessions THIS call revoked, sorted; empty on a repeat. */
  readonly revokedIds: readonly string[];
}

export async function revokeSessionsWithEffects(
  tx: Tx,
  audit: AuditWriter,
  request: RevocationRequest,
): Promise<RevocationResult> {
  let found = true;
  let revokedIds: string[];
  if (request.mode === 'selected') {
    // Binds user id AND session id: another user's or tenant's session reads as missing.
    const valid = z.uuid().safeParse(request.sessionId).success;
    const session = valid
      ? await lockUserSession(tx, request.userId, request.sessionId)
      : undefined;
    // A session that is gone, expired or already revoked reads as missing, like GET (404).
    found = session?.live === true;
    // An expired session is left alone: it is not "newly revoked" (no audit, no event).
    revokedIds =
      session?.live && (await revokeSession(tx, session.sessionId, request.reason))
        ? [session.sessionId]
        : [];
  } else {
    revokedIds = await revokeUserSessions(
      tx,
      request.userId,
      request.reason,
      request.mode === 'all-except-current' ? request.currentSessionId : undefined,
    );
  }
  for (const sessionId of revokedIds) {
    await audit.record(tx, {
      action: 'auth.session_revoked',
      actor: request.actor,
      objectId: sessionId,
      after: { userId: request.userId, reason: request.reason },
      ...(request.context === undefined ? {} : { context: request.context }),
    });
  }
  if (revokedIds.length > 0) await insertEvent(tx, request, revokedIds);
  return { found, revokedIds };
}

async function insertEvent(
  tx: Tx,
  request: RevocationRequest,
  revokedIds: readonly string[],
): Promise<void> {
  const payload: SessionsRevokedEvent = {
    userId: request.userId,
    reason: request.reason,
    mode: request.mode,
    keptSessionId: request.mode === 'all-except-current' ? request.currentSessionId : null,
    sessionIds: revokedIds.slice(0, SESSIONS_REVOKED_MAX_IDS),
    sessionCount: revokedIds.length,
  };
  const checked = sessionsRevokedEventSchema.parse(payload);
  try {
    await tx.execute(sql`
      INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
      VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${SESSIONS_REVOKED_EVENT},
              ${SESSIONS_REVOKED_VERSION}, ${JSON.stringify(checked)}::jsonb)`);
  } catch (error) {
    throw toAuditError(error); // fixed message + SQLSTATE: the driver error (SQL, params) is dropped
  }
}
