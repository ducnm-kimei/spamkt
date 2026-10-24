// Refresh and logout (S1-07g; US-TEN-03, 06, 07, US-AUD-01; CLAUDE.md invariants 1, 7, 8). No
// route here (S1-07i). The refresh token comes from its cookie, the tenant from the host.
//
// refresh(): one transaction rotates the token (sessions.repository rotateRefreshToken: session row
// lock, strict reuse detection, idle expiry slid and clamped to the absolute one) and re-checks the
// session's user and tenant are active (isSessionActive); a refusal there rolls the rotation back.
// Reuse of a used token revokes the session (refresh_reuse) and writes auth.session_revoked
// (system) in that same transaction, which COMMITS before `invalid` is returned. The new access
// token is signed and returned only after the commit; then the token cleanup is requested, best
// effort. Every refusal is the same `invalid` (401 AUTH_REFRESH_INVALID; the cookie is cleared).
//
// logout(): revokes the CURRENT session of the verified principal (reason self) and writes
// auth.logout and auth.session_revoked (user) in one transaction; a session already revoked (or
// another user's) changes nothing and writes nothing. Session ids never come from a request body.
import { withTenant } from '../../platform/db/index.js';
import type { AuditWriter } from '../audit/audit-writer.js';
import type { AuditContext } from '../audit/audit-entry.js';
import type { ApiAuthConfig } from '../../platform/config/auth.js';
import { type IssuedTokens, type LoginDeps, requestTokenCleanup } from './login.service.js';
import {
  isSessionActive,
  lockSession,
  revokeSession,
  rotateRefreshToken,
} from './sessions.repository.js';
import { generateRefreshToken, refreshTokenDigest, signAccessToken } from './token.service.js';

export type RefreshOutcome =
  ({ readonly kind: 'success' } & IssuedTokens) | { readonly kind: 'invalid' };

export interface SessionDeps {
  readonly audit: AuditWriter;
  readonly auth: ApiAuthConfig;
  readonly onBestEffortFailure?: LoginDeps['onBestEffortFailure'];
}

/** Rolls the refresh transaction back when the session's user or tenant is no longer active. */
class Inactive extends Error {}

export class SessionService {
  constructor(private readonly deps: SessionDeps) {}

  /** Rotates the presented refresh token of the host's tenant. */
  async refresh(
    ctx: AuditContext & { readonly tenantId: string; readonly ip: string },
    presented: unknown,
  ): Promise<RefreshOutcome> {
    const digest = refreshTokenDigest(presented);
    if (digest === undefined) return { kind: 'invalid' };
    const next = generateRefreshToken();
    let outcome;
    try {
      outcome = await withTenant(ctx.tenantId, async (tx) => {
        const rotated = await rotateRefreshToken(tx, digest, next.digest, {
          idleSeconds: this.deps.auth.refreshIdleTtlSeconds,
          ip: ctx.ip,
        });
        if (rotated.kind === 'reused') {
          await this.deps.audit.record(tx, {
            action: 'auth.session_revoked',
            actor: { kind: 'system' },
            objectId: rotated.sessionId,
            after: { userId: rotated.userId, reason: 'refresh_reuse' },
            context: ctx,
          });
        }
        if (rotated.kind !== 'rotated') return rotated;
        if (!(await isSessionActive(tx, { sub: rotated.userId, sid: rotated.sessionId }))) {
          throw new Inactive();
        }
        return rotated;
      });
    } catch (error) {
      if (error instanceof Inactive) return { kind: 'invalid' };
      throw error;
    }
    if (outcome.kind !== 'rotated') return { kind: 'invalid' };
    const accessToken = await signAccessToken(this.deps.auth, {
      tid: ctx.tenantId,
      sub: outcome.userId,
      sid: outcome.sessionId,
    });
    await requestTokenCleanup(ctx.tenantId, this.deps.onBestEffortFailure);
    return {
      kind: 'success',
      accessToken,
      expiresIn: this.deps.auth.accessTokenTtlSeconds,
      refreshToken: next.token,
      refreshExpiresAt: outcome.idleExpiresAt,
      sessionId: outcome.sessionId,
      userId: outcome.userId,
    };
  }

  /** Revokes the principal's current session; true if this call revoked it. */
  async logout(
    ctx: AuditContext & { readonly tenantId: string },
    principal: { readonly sub: string; readonly sid: string },
  ): Promise<boolean> {
    return withTenant(ctx.tenantId, async (tx) => {
      const session = await lockSession(tx, principal.sid);
      if (session === undefined || session.userId !== principal.sub) return false;
      if (!(await revokeSession(tx, principal.sid, 'self'))) return false;
      const actor = { kind: 'user', id: principal.sub } as const;
      await this.deps.audit.record(tx, {
        action: 'auth.logout',
        actor,
        objectId: principal.sid,
        after: { userId: principal.sub },
        context: ctx,
      });
      await this.deps.audit.record(tx, {
        action: 'auth.session_revoked',
        actor,
        objectId: principal.sid,
        after: { userId: principal.sub, reason: 'self' },
        context: ctx,
      });
      return true;
    });
  }
}
